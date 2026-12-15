// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_NAMES, APP_PORTS } from '../../shared/coexist'
import { encodeError, LocalizedError } from '../../shared/i18n/errors'
import { freezeStateFiles } from '../state-file'
import type { InboxItem } from '../../shared/inbox'
import { IPC } from '../../shared/ipc'
import type { Share, ShareRules } from '../../shared/sharing'
import { SHARING_HOST_METHODS, type DoorView, type SharingOverview } from '../../shared/sharing-host'
import { parseInvite } from '../../shared/sharing-protocol'
import { GuestSessions } from './guest-sessions'
import { GuestBook, GuestStore, type GuestShares } from './guests'
import { SharingHost, type SharingHostDeps } from './host'
import { sharingHostHandlers } from './host-ipc'
import { SharingLog } from './log'
import { PublishedStore } from './published'
import { startSharing, wayIn } from './wiring'

const DAY = 24 * 3600_000
const rules = (o: Partial<ShareRules> = {}): ShareRules => ({ memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5, ...o })
const wait = (ms = 80) => new Promise<void>((r) => setTimeout(r, ms))

class FakeShares implements GuestShares {
  rows: Share[] = []
  fails: string | null = null
  listeners = new Set<(id: string) => void>()
  list = () => this.rows
  get = (id: string) => this.rows.find((s) => s.id === id) ?? null
  onChange = (cb: (id: string) => void) => (this.listeners.add(cb), () => void this.listeners.delete(cb))
  set(id: string, o: Partial<Share> | null): Share {
    this.rows = this.rows.flatMap((s) => (s.id !== id ? [s] : o ? [{ ...s, ...o }] : []))
    for (const cb of this.listeners) cb(id)
    return this.get(id)!
  }
  recover = async () => undefined
  create = async (g: { id: string; name: string }, sourceProfile: string, r: ShareRules, id = 'x'): Promise<Share> => {
    if (this.fails) throw new LocalizedError(this.fails)
    this.rows = [...this.rows, { ...r, id, guestId: g.id, guestName: g.name, sourceProfile, profile: `share-${id}`, revision: 1, promptRevision: 1, state: 'preparing', reason: null }]
    return this.set(id, { state: 'ready' })
  }
  start = async (id: string) => this.set(id, { state: 'ready' })
  stop = async (id: string) => (this.set(id, { state: 'stopped' }), { stopped: true })
  end = async (id: string) => (this.set(id, null), { stopped: true })
  update = async (id: string, r: ShareRules) => this.set(id, { ...r, revision: this.get(id)!.revision + 1 })
}

const HERE = { installed: true, running: true, dnsName: 'mac.tail.ts.net', loginName: 'g@x' }

let dir: string
let t: number
let calls: string[]
let shares: FakeShares
let book: GuestBook
let host: SharingHost
let seen: SharingOverview[]
let items: InboxItem[]
let state: { installed: boolean; running: boolean; dnsName: string; loginName: string }
let deps: SharingHostDeps
let tail: Record<'status' | 'publish' | 'takeBack' | 'serves', ReturnType<typeof vi.fn>>
let serves: boolean

/** As after a restart of the app. */
function make(o: Partial<SharingHostDeps> = {}): SharingHost {
  book = new GuestBook(new GuestStore(dir), shares, () => t, (p) => `A ${p}`)
  deps = {
    book, shares, sessions: new GuestSessions(dir, () => t), log: new SharingLog(dir, () => t),
    tailscale: tail as unknown as SharingHostDeps['tailscale'], published: new PublishedStore(dir), port: 4321,
    startServer: vi.fn(async () => {
      calls.push('listen')
      return {
        port: 4321, connected: () => false, drop: () => undefined, close: async () => void calls.push('close'),
        openPublic: async (port: number) => port, closePublic: async () => undefined, turnKey: () => null, relay: async () => ({ ok: false, reason: 'gone' }) as const
      }
    }),
    cannot: () => null, sources: async () => [], botName: (p) => `A ${p}`, checkFolder: () => undefined,
    memories: vi.fn(() => []), forget: vi.fn(async () => undefined), profiles: () => [], deleteProfile: vi.fn(async () => undefined),
    inbox: {
      items: () => items,
      upsertExternal: (i) => (items.push(i), true),
      resolve: (key) => void (items = items.filter((i) => i.key !== key))
    },
    ...o
  }
  host = new SharingHost(deps)
  host.onChange((x) => seen.push(x))
  return host
}
const start = async (o: Partial<SharingHostDeps> = {}) => {
  await make(o).start()
  return host
}
/** Up to the request; `approve` gives the guest's id. */
const asked = async (o: { accessUntil?: number | null; bots?: string[] } = {}) => {
  const { invite } = await host.sharingInvite({ guestName: 'Anna', accessUntil: o.accessUntil ?? null, shares: (o.bots ?? ['kira']).map((sourceProfile) => ({ sourceProfile, rules: rules() })) })
  const { url, code } = parseInvite(invite)!
  return { url, code, ...book.join('anna@x', code, 'MacBook')! }
}
const joined = async () => {
  const a = await asked()
  return { ...a, id: (await host.sharingAnswer(a.request, true))!, token: (book.claim('anna@x', a.request, a.secret) as { token: string }).token }
}

beforeEach(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'sharing-host-'))
  t = Date.now()
  calls = []
  seen = []
  items = []
  shares = new FakeShares()
  state = HERE
  serves = true
  tail = {
    status: vi.fn(async () => (calls.push('status'), state)),
    publish: vi.fn(async (port: number) => (calls.push(`publish ${port}`), 'https://mac.tail.ts.net:8782/')),
    takeBack: vi.fn(async (port: number) => (calls.push(`unpublish ${port}`), 'gone')),
    serves: vi.fn(async () => serves)
  }
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(async () => {
  await host.stop()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the switch', () => {
  it('not once turned on: no listener, no Tailscale, no file', async () => {
    await start()
    expect(await host.sharingGet()).toEqual({ on: false, problem: null, address: null, guests: [], requests: [], invites: [] })
    await host.sharingSetOn(false)
    await wait()
    expect(host.isUp()).toBe(false)
    await host.stop()
    expect(calls).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('on: it listens, then it is published; off: the other way round', async () => {
    await start()
    expect(await host.sharingSetOn(true)).toMatchObject({ on: true, problem: null, address: 'https://mac.tail.ts.net:8782/' })
    expect(calls).toEqual(['status', 'listen', 'publish 4321'])
    expect(host.isUp()).toBe(true)
    calls = []
    expect(await host.sharingSetOn(false)).toMatchObject({ on: false, problem: null, address: null })
    expect(calls).toEqual(['status', 'unpublish 4321', 'close'])
    expect(host.isUp()).toBe(false)
  })
  it('on again gets a new listener, however quickly', async () => {
    await start()
    await host.sharingSetOn(true)
    const off = host.sharingSetOn(false)
    const on = host.sharingSetOn(true)
    await off
    await on
    expect(calls.slice(3)).toEqual(['status', 'unpublish 4321', 'close', 'status', 'listen', 'publish 4321', 'status'])
    expect(await host.sharingGet()).toMatchObject({ on: true, address: expect.any(String) })
  })
  it('at quit it is unpublished, then closed, and stays on for the next start', async () => {
    await start()
    await host.sharingSetOn(true)
    calls = []
    await host.stop()
    expect(calls).toEqual(['status', 'unpublish 4321', 'close'])
    calls = []
    await start()
    expect(calls).toEqual(['status', 'listen', 'publish 4321'])
  })
  it('when it cannot be published nobody listens', async () => {
    await start()
    tail.publish.mockRejectedValue(new LocalizedError('mobile.portTaken', { port: 1, taken: 'x' }))
    expect(await host.sharingSetOn(true)).toMatchObject({ on: true, address: null, problem: { code: 'serve', text: expect.stringContaining('mobile.portTaken') } })
    expect(calls).toEqual(['status', 'listen', 'close'])
    await expect(host.sharingInvite({ guestName: 'A', accessUntil: null, shares: [{ sourceProfile: 'k', rules: rules() }] })).rejects.toThrow('notReachable')
  })
  it('each problem has its cause', async () => {
    await start()
    const problem = async () => (await host.sharingSetOn(true)).problem?.code
    state = { ...HERE, installed: false, running: false }
    expect(await problem()).toBe('noTailscale')
    state = { ...HERE, running: false }
    expect(await problem()).toBe('tailscaleOff')
    expect(calls).not.toContain('listen')
    state = HERE
    vi.mocked(deps.startServer).mockRejectedValueOnce(new Error('EADDRINUSE'))
    expect(await problem()).toBe('broken')
    expect(tail.publish).not.toHaveBeenCalled()
    expect(await problem()).toBeUndefined()
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    expect(await host.sharingGet()).toMatchObject({ on: true, unreadable: true, problem: { code: 'broken' }, guests: [] })
  })
  it.each([['external', 'builtinOnly'], ['macosOld', 'macosOld'], ['engineOld', 'engineOld']] as const)('%s: it is not turned on', async (code, error) => {
    await start({ cannot: () => code })
    await expect(host.sharingSetOn(true)).rejects.toThrow(`sharing.${error}`)
    expect((await host.sharingGet()).problem).toEqual({ code })
    expect(calls).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('in external mode it does not start again either', async () => {
    await start()
    await host.sharingSetOn(true)
    await host.stop()
    calls = []
    await start({ cannot: () => 'external' })
    expect(calls).toEqual([])
    expect(await host.sharingGet()).toMatchObject({ on: true, problem: { code: 'external' } })
  })
  it('what may pass is tried again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    state = { ...HERE, running: false }
    await start()
    await host.sharingSetOn(true)
    state = HERE
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await host.sharingGet()).toMatchObject({ problem: null, address: expect.any(String) })
  })
  it('a list of guests that can be read again is no problem any more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await start()
    await host.sharingSetOn(true)
    const file = join(dir, 'sharing-guests.json')
    const good = fs.readFileSync(file)
    vi.spyOn(book, 'isOn').mockImplementationOnce(() => { throw new LocalizedError('sharing.storeBroken') })
    fs.writeFileSync(file, '{')
    await (host as unknown as { sync(): Promise<void> }).sync()
    fs.writeFileSync(file, good)
    expect((await host.sharingGet()).problem?.code).toBe('broken')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await host.sharingGet()).toMatchObject({ on: true, problem: null, address: expect.any(String) })
    expect(calls.filter((c) => c === 'listen')).toHaveLength(1)
  })
  it('that it could not be unpublished does not keep the listener', async () => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockRejectedValueOnce(new Error('x'))
    await host.sharingSetOn(false)
    expect(calls.at(-1)).toBe('close')
  })
})

describe('what is on the tailnet', () => {
  const file = () => join(dir, 'sharing-published.json')
  const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf8')).published
  const minute = () => vi.advanceTimersByTimeAsync(60_000)
  const problem = async () => (await host.sharingGet()).problem
  const OTHER = { ...HERE, dnsName: 'mac.other.ts.net', loginName: 'h@x' }
  const FAILED = { code: 'unpublish', text: encodeError('sharing.unpublish') }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  it('is on the disk from before it is published until it is not any more', async () => {
    await start()
    tail.publish.mockImplementationOnce(async () => {
      expect(onDisk()).toEqual([{ dnsName: HERE.dnsName, loginName: HERE.loginName, port: 4321 }])
      return 'https://mac.tail.ts.net:8782/'
    })
    expect((await host.sharingSetOn(true)).address).not.toBeNull()
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    await host.sharingSetOn(false)
    expect(fs.existsSync(file())).toBe(false)
  })
  it('is not published when that cannot be noted', async () => {
    await start()
    const thaw = freezeStateFiles([join(dir, 'x')])
    await (host.sharingSetOn(true).catch(() => undefined))
    thaw()
    await host.sharingSetOn(true)
    tail.publish.mockClear()
    state = { ...HERE, dnsName: 'new.tail.ts.net' }
    const again = freezeStateFiles([join(dir, 'x')])
    await minute()
    expect(tail.publish).not.toHaveBeenCalled()
    expect(await problem()).toMatchObject({ code: 'serve', text: expect.stringContaining('moving') })
    again()
  })
  it('what could not be taken back is shown, and tried again each minute', async () => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockRejectedValue(new Error('x'))
    expect(await host.sharingSetOn(false)).toMatchObject({ on: false, problem: FAILED })
    await minute()
    expect(tail.takeBack).toHaveBeenCalledTimes(2)
    expect(await problem()).toEqual(FAILED)
    tail.takeBack.mockResolvedValue('gone')
    await minute()
    expect(await problem()).toBeNull()
    expect(fs.existsSync(file())).toBe(false)
    calls = []
    await minute()
    expect(calls).toEqual([])
  })
  it('and at the next start, also when it is off by then', async () => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockRejectedValue(new Error('x'))
    await host.sharingSetOn(false)
    await host.stop()
    tail.takeBack.mockClear()
    await start()
    expect(tail.takeBack).toHaveBeenCalledWith(4321)
    expect(await problem()).toEqual(FAILED)
    expect(host.isUp()).toBe(false) // the next quit need not wait for it
    tail.takeBack.mockResolvedValue('gone')
    await minute()
    expect(await problem()).toBeNull()
  })
  it('while Tailscale does not run it is not taken for gone', async () => {
    await start()
    await host.sharingSetOn(true)
    state = { ...HERE, running: false }
    expect((await host.sharingSetOn(false)).problem).toEqual(FAILED)
    expect(tail.takeBack).not.toHaveBeenCalled()
  })
  it.each([['left', true], ['none', false], ['gone', false]] as const)('the note stays only while it is still there: %s', async (what, stays) => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockResolvedValue(what)
    expect((await host.sharingSetOn(false)).problem).toEqual(stays ? FAILED : null)
    expect(fs.existsSync(file())).toBe(stays)
  })
  it('a note of it that cannot be read is not `nothing`', async () => {
    fs.writeFileSync(file(), '{')
    await start()
    expect(tail.takeBack).toHaveBeenCalledWith(4321)
    expect(fs.existsSync(file())).toBe(false)
  })
  it('is looked at each minute, and not published again needlessly', async () => {
    await start()
    await host.sharingSetOn(true)
    calls = []
    await minute()
    expect(calls).toEqual(['status'])
    expect((await host.sharingGet()).address).not.toBeNull()
  })
  it.each([['off', { running: false }, 'tailscaleOff'], ['gone', { installed: false, running: false }, 'noTailscale']] as const)('Tailscale is %s: no invite, until it is back', async (_n, how, code) => {
    await start()
    await host.sharingSetOn(true)
    state = { ...HERE, ...how }
    await minute()
    expect(await host.sharingGet()).toMatchObject({ on: true, address: null, problem: { code } })
    await expect(host.sharingInvite({ guestName: 'A', accessUntil: null, shares: [{ sourceProfile: 'k', rules: rules() }] })).rejects.toThrow('notReachable')
    state = HERE
    await minute()
    expect(await host.sharingGet()).toMatchObject({ address: expect.any(String), problem: null })
    expect(calls.filter((c) => c === 'listen')).toHaveLength(1)
  })
  it('an entry that is gone is put back; one that cannot be told of is a problem', async () => {
    await start()
    await host.sharingSetOn(true)
    serves = false
    await minute()
    expect(tail.publish).toHaveBeenCalledTimes(2)
    expect((await host.sharingGet()).address).not.toBeNull()
    tail.serves.mockRejectedValueOnce(new Error('x'))
    await minute()
    expect(await host.sharingGet()).toMatchObject({ address: null, problem: { code: 'serve' } })
  })
  it('another name: the new address', async () => {
    await start()
    await host.sharingSetOn(true)
    state = { ...HERE, dnsName: 'new.tail.ts.net' }
    tail.publish.mockResolvedValueOnce('https://new.tail.ts.net:8782/')
    await minute()
    expect((await host.sharingGet()).address).toContain('new.')
    expect(onDisk()).toMatchObject([{ dnsName: 'new.tail.ts.net' }])
  })
  it('another account: the new address, and what is left under the other is said until it is gone', async () => {
    await start()
    await host.sharingSetOn(true)
    state = OTHER
    tail.takeBack.mockResolvedValue('none')
    await minute()
    expect(tail.publish).toHaveBeenCalledTimes(2)
    const said = { code: 'otherAccount', text: '⟦sharing.otherAccount⟧{"name":"g@x"}' }
    expect(await problem()).toEqual(said)
    expect(await host.sharingSetOn(false)).toMatchObject({ problem: said })
    expect(onDisk()).toMatchObject([{ loginName: 'g@x' }])
    await host.stop()
    await start()
    expect(await problem()).toEqual(said)
    state = HERE
    await minute()
    expect(await problem()).toBeNull()
    expect(fs.existsSync(file())).toBe(false)
  })
  it.each([
    ['another tailnet name', { dnsName: 'mac.renamed.ts.net' }],
    ['another name and address', { dnsName: 'mac.renamed.ts.net', loginName: 'h@x' }]
  ])('what is there under %s of the same account is taken away', async (_n, how) => {
    await start()
    await host.sharingSetOn(true)
    state = { ...HERE, ...how }
    calls = []
    await minute()
    expect(calls).toEqual(['status', 'unpublish 4321', 'publish 4321'])
    expect(await problem()).toBeNull()
    expect(onDisk()).toMatchObject([how])
    // And after a crash, with sharing off since.
    state = HERE
    await host.sharingSetOn(false)
    expect([await problem(), fs.existsSync(file())]).toEqual([null, false])
  })
  it('another address of the same account is the same entry', async () => {
    await start()
    await host.sharingSetOn(true)
    state = { ...HERE, loginName: 'h@x' }
    calls = []
    await minute()
    expect(calls).toEqual(['status'])
    expect(await problem()).toBeNull()
  })
  it('what is ours now is not taken for what is left elsewhere', async () => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockResolvedValue('none')
    state = OTHER
    await minute()
    tail.takeBack.mockResolvedValue('gone') // of both
    await make().start() // as after a crash
    expect(onDisk()).toHaveLength(2)
    tail.takeBack.mockRejectedValueOnce(new Error('x'))
    await host.sharingSetOn(false)
    expect(onDisk()).toHaveLength(2)
  })
  it('the owner may put that notice away, and it is still taken back one day', async () => {
    await start()
    await host.sharingSetOn(true)
    state = OTHER
    tail.takeBack.mockResolvedValue('none')
    await minute()
    expect((await host.sharingGet()).problem?.code).toBe('otherAccount')
    expect((await host.sharingPutAway()).problem).toBeNull()
    await minute()
    expect(await problem()).toBeNull()
    await host.sharingSetOn(false)
    await host.stop()
    await start()
    expect(await problem()).toBeNull()
    state = HERE
    tail.takeBack.mockResolvedValue('gone')
    await host.stop()
    await start()
    expect(fs.existsSync(file())).toBe(false)
  })
  it('that something could not be taken back cannot be put away', async () => {
    await start()
    await host.sharingSetOn(true)
    tail.takeBack.mockRejectedValue(new Error('x'))
    await host.sharingSetOn(false)
    expect((await host.sharingPutAway()).problem).toEqual(FAILED)
  })
  it('what is left is shown beside another problem', async () => {
    await start()
    await host.sharingSetOn(true)
    state = OTHER
    tail.takeBack.mockResolvedValue('none')
    await minute()
    expect(await host.sharingGet()).not.toHaveProperty('also')
    state = { ...OTHER, running: false }
    await minute()
    expect(await host.sharingGet()).toMatchObject({ problem: { code: 'tailscaleOff' }, also: { code: 'otherAccount' } })
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    expect(await host.sharingGet()).toMatchObject({ problem: { code: 'broken' }, also: { code: 'otherAccount' } })
  })
  it('when the Mac wakes it is looked at at once, but only if there is something to look at', async () => {
    let woke!: () => void
    startSharing({ on: () => undefined, quit: () => undefined }, make(), { on: (_e, cb) => { woke = cb } })
    await vi.advanceTimersByTimeAsync(10)
    woke()
    await vi.advanceTimersByTimeAsync(10)
    expect(calls).toEqual([])
    await host.sharingSetOn(true)
    calls = []
    state = { ...HERE, running: false }
    woke()
    await vi.advanceTimersByTimeAsync(10)
    expect(await problem()).toEqual({ code: 'tailscaleOff' })
  })
  it('off is off also while the list of guests cannot be read', async () => {
    await start()
    await host.sharingSetOn(true)
    fs.writeFileSync(join(dir, 'sharing-guests.json'), '{')
    await host.sharingSetOn(false).catch(() => undefined)
    expect(calls.slice(-2)).toEqual(['unpublish 4321', 'close'])
    expect(await host.sharingGet()).toMatchObject({ on: false, unreadable: true })
  })
})

it('a run from the sources uses neither the installed app’s port nor Tailscale', async () => {
  const env = (slot: string) => ({ [`${APP_NAMES.envPrefix}DEV_SLOT`]: slot })
  const ports = [wayIn(false, {}), wayIn(false, env('1'))]
  for (const w of ports) expect(await w.tailscale.publish(w.port)).toBe(`http://127.0.0.1:${w.port}/`)
  expect(new Set([...ports.map((w) => w.port), APP_PORTS.sharing]).size).toBe(3)
  expect(wayIn(true, env('1')).port).toBe(APP_PORTS.sharing)
})

describe('what is shown', () => {
  beforeEach(async () => {
    await start()
    await host.sharingSetOn(true)
  })
  it('holds no token, code or hash', async () => {
    const a = await joined()
    const b = await asked()
    const c = await asked().catch(() => null)
    await host.sharingInvite({ guestName: 'C', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: rules() }] })
    const o = await host.sharingGet()
    await wait()
    expect([o.guests.length, o.requests.length, o.invites.length]).toEqual([1, 2, 1])
    const text = JSON.stringify([o, seen, items])
    for (const x of [a.token, a.code, a.secret, b.code, b.secret, c!.code]) expect(text).not.toContain(x)
    expect(text).not.toMatch(/[0-9a-f]{33}/)
  })
  it('a request, with until when they get access', async () => {
    const until = t + DAY
    const { number, request } = await asked({ accessUntil: until, bots: ['kira', 'mira'] })
    expect((await host.sharingGet()).requests).toEqual([{ id: request, guestName: 'Anna', device: 'MacBook', login: 'anna@x', number, bots: ['A kira', 'A mira'], at: t, accessUntil: until }])
  })
  it('approving gives the guest’s id; refusing none; a bot that cannot be made shows why', async () => {
    const a = await asked()
    expect(await host.sharingAnswer(a.request, false)).toBeNull()
    shares.fails = 'sharing.modelRuntime'
    const id = await host.sharingAnswer((await asked()).request, true)
    const [guest] = (await host.sharingGet()).guests
    expect(guest.id).toBe(id)
    expect(guest.shares).toMatchObject([{ state: 'stopped', reason: expect.stringContaining('modelRuntime'), botName: 'A kira', usedToday: 0 }])
    await expect(host.sharingAnswer('x', true)).rejects.toThrow('noRequest')
  })
  it('is told after each change', async () => {
    await wait()
    seen = []
    const { id } = await joined()
    await wait()
    expect(seen.at(-1)).toMatchObject({ on: true, guests: [{ id }], requests: [] })
    shares.set(shares.rows[0].id, { state: 'stopped' })
    await wait()
    expect(seen.at(-1)!.guests[0].shares[0].state).toBe('stopped')
  })
  it('a request is in inbox until it is answered, or is over', async () => {
    const told: InboxItem[] = []
    host.onJoin((x) => told.push(...x))
    const a = await asked()
    const b = await asked()
    await wait()
    const item = (r: string) => ({ key: `guest-join:${r}`, kind: 'guest-join', title: expect.any(String), titleKey: 'inbox.guestJoin', who: 'Anna', joinRequest: r, at: Math.floor(t / 1000) })
    expect(items).toEqual([item(a.request), item(b.request)])
    await host.sharingAnswer(a.request, true)
    await wait()
    expect(items).toEqual([item(b.request)])
    expect(told).toHaveLength(2)
    t += DAY
    await book.expire()
    await wait()
    expect(items).toEqual([])
  })
  it('a list that cannot be read changes none of those, and nobody is told twice', async () => {
    const told: InboxItem[] = []
    host.onJoin((x) => told.push(...x))
    await asked()
    await wait()
    const path = join(dir, 'sharing-guests.json')
    const good = fs.readFileSync(path)
    fs.writeFileSync(path, '{')
    shares.set('x', null)
    await wait()
    expect(seen.at(-1)).toMatchObject({ unreadable: true, on: true })
    expect(items).toHaveLength(1)
    fs.writeFileSync(path, good)
    shares.set('x', null)
    await wait()
    expect([items.length, told.length]).toEqual([1, 1])
    expect(seen.at(-1)).not.toHaveProperty('unreadable')
  })
  it('and none of that while it is off; somebody else’s items stay', async () => {
    items = [{ key: 'x', kind: 'done', title: '', who: '', at: 1 }]
    await asked()
    await wait()
    expect(items).toHaveLength(2)
    await host.sharingSetOn(false)
    await wait()
    expect(items.map((i) => i.key)).toEqual(['x'])
  })
})

describe('what the owner does', () => {
  let guest: string
  let share: string
  beforeEach(async () => {
    await start()
    await host.sharingSetOn(true)
    guest = (await joined()).id
    share = shares.rows[0].id
  })
  it('an invite leads to the published address', async () => {
    expect((await asked()).url).toBe('https://mac.tail.ts.net:8782')
  })
  it('rules that were shown before others were saved are not saved', async () => {
    expect(await host.sharingUpdateShare(share, rules({ dailyLimit: 7 }), 1)).toMatchObject({ revision: 2, dailyLimit: 7, botName: 'A kira' })
    await expect(host.sharingUpdateShare(share, rules({ dailyLimit: 9 }), 1)).rejects.toThrow('changedMeanwhile')
    await expect(host.sharingUpdateShare(share, rules({ dailyLimit: 9 }), undefined as never)).rejects.toThrow('changedMeanwhile')
    expect(shares.get(share)!.dailyLimit).toBe(7)
    const both = await Promise.allSettled([3, 4].map((dailyLimit) => host.sharingUpdateShare(share, rules({ dailyLimit }), 2)))
    expect(both.map((x) => x.status)).toEqual(['fulfilled', 'rejected'])
  })
  it('leaves rows in the log', async () => {
    await host.sharingUpdateShare(share, rules(), 1)
    await host.sharingSuspend(guest, true)
    await host.sharingSuspend(guest, false)
    await host.sharingRevoke(guest, { deleteProfile: false })
    expect((await host.sharingLog(guest)).map((r) => r.kind)).toEqual(['revoke', 'resume', 'suspend', 'rules', 'start'])
  })
  it('also of shares that start and end, and of a change of until when', async () => {
    const { id } = await host.sharingAddShare(guest, 'mira', rules())
    shares.set(id, { state: 'stopped' })
    await host.sharingStartShare(id)
    await host.sharingEndShare(id, { deleteProfile: true })
    await host.sharingSetGuest(guest, { expiresAt: t + DAY })
    await host.sharingSetGuest(guest, { expiresAt: t + DAY, name: 'Annie' })
    await host.sharingSetGuest(guest, { expiresAt: null })
    expect((await host.sharingLog(guest)).map(({ share: s, kind, detail }) => [s, kind, detail])).toEqual([
      [null, 'expiry', ''], [null, 'expiry', String(t + DAY)], [id, 'end', 'A mira'], [id, 'start', 'A mira'], [id, 'start', 'A mira'], [share, 'start', 'A kira']
    ])
  })
  it('the memories of a share are those of its bot; of none there are none', async () => {
    await host.sharingUpdateShare(share, rules({ memory: 'own' }), 1)
    await host.sharingMemories(share)
    await host.sharingForget(share, 'all')
    expect(vi.mocked(deps.memories).mock.calls[0][0]).toMatchObject({ id: share, sourceProfile: 'kira' })
    expect(vi.mocked(deps.forget).mock.calls[0]).toMatchObject([{ id: share }, 'all'])
    await expect(host.sharingMemories('x')).rejects.toThrow('unknown')
    await expect(host.sharingForget('x', 'all')).rejects.toThrow('unknown')
    vi.mocked(deps.memories).mockImplementation(() => { throw new LocalizedError('sharing.memoryUnreadable') })
    await expect(host.sharingMemories(share)).rejects.toThrow('memoryUnreadable')
  })
  it('what a share’s guest taught is there after it ended, and after the guest', async () => {
    const { id } = await host.sharingAddShare(guest, 'mira', rules())
    vi.mocked(deps.memories).mockImplementation((s) => (s.sourceProfile === 'mira' ? [{ id: 'm1', text: 'x', date: null, kind: 'memory' }] : []))
    expect(await host.sharingEnded()).toEqual([])
    await host.sharingEndShare(id, { deleteProfile: true })
    const mine = { share: id, botName: 'A mira', guestName: 'Anna', endedAt: t, memories: 1 }
    expect(await host.sharingEnded()).toEqual([mine]) // nothing is left of the other
    await host.sharingRevoke(guest, { deleteProfile: true })
    await host.stop()
    await start({ memories: deps.memories, forget: deps.forget })
    expect(await host.sharingEnded()).toEqual([mine])
    expect(await host.sharingMemories(id)).toHaveLength(1)
    await host.sharingForget(id, 'all')
    expect(vi.mocked(deps.forget).mock.calls).toEqual([[{ id, sourceProfile: 'mira', ended: true }, 'all']])
    vi.mocked(deps.memories).mockImplementation(() => { throw new Error('x') })
    expect((await host.sharingEnded()).map((e) => e.memories)).toEqual([null, null])
  })
  it('a folder that may not be shared', async () => {
    expect(await host.sharingCheckFolder('/x')).toBeNull()
    deps.checkFolder = vi.fn()
    await host.sharingCheckFolder('/x', 'id')
    expect(deps.checkFolder).toHaveBeenCalledWith('/x', 'id')
    deps.checkFolder = () => { throw new LocalizedError('sharing.folderTaken') }
    expect(await host.sharingCheckFolder('/x')).toContain('folderTaken')
  })
  it('kept profiles: those that no share uses, and only those can be deleted', async () => {
    const lost = 'share-00000000000000ff'
    await host.sharingEndShare(share, { deleteProfile: false })
    deps.profiles = () => [`share-${share}`, lost]
    expect(await host.sharingKept()).toEqual([
      { profile: `share-${share}`, botName: 'A kira', guestName: 'Anna', endedAt: t },
      { profile: lost, botName: null, guestName: null, endedAt: null }
    ])
    const { id } = await host.sharingAddShare(guest, 'mira', rules())
    deps.profiles = () => [`share-${share}`, `share-${id}`]
    expect((await host.sharingKept()).map((k) => k.profile)).toEqual([`share-${share}`])
    await expect(host.sharingDeleteKept(`share-${id}`)).rejects.toThrow('profileInUse')
    shares.fails = 'sharing.sourceGone' // one that is still to be made
    await host.sharingAnswer((await asked()).request, true)
    const planned = (await host.sharingGet()).guests[1].shares[0].profile
    await expect(host.sharingDeleteKept(planned)).rejects.toThrow('profileInUse')
    for (const bad of ['default', 'kira', 'share-anna', `share-${share}/..`, '../x', '', null as never]) await expect(host.sharingDeleteKept(bad)).rejects.toThrow('unknown')
    expect(deps.deleteProfile).not.toHaveBeenCalled()
    await host.sharingDeleteKept(`share-${share}`)
    expect(deps.deleteProfile).toHaveBeenCalledWith(`share-${share}`)
    expect(book.kept()).toEqual([])
  })
  it('a list of shares that cannot be read deletes nothing', async () => {
    shares.list = () => { throw new LocalizedError('sharing.storeBroken') }
    await expect(host.sharingDeleteKept('share-00000000000000ff')).rejects.toThrow('storeBroken')
    expect(deps.deleteProfile).not.toHaveBeenCalled()
  })
})

it('over IPC: nothing at all where it may not start', async () => {
  make()
  const h = sharingHostHandlers({ services: { sharingHost: host } as never, userData: dir, send: vi.fn(), pickFolder: async () => null })
  for (const m of SHARING_HOST_METHODS) await expect(h[IPC[m]](true), m).rejects.toThrow('sharing.notHome')
  expect([calls, fs.readdirSync(dir)]).toEqual([[], []])
})

it('over IPC: every method, and what changes goes to the windows', async () => {
  await start()
  const send = vi.fn()
  const pickFolder = vi.fn(async () => '/x')
  const h = sharingHostHandlers({ services: { sharingHost: host } as never, userData: dir, send, pickFolder })
  expect(Object.keys(h).sort()).toEqual(SHARING_HOST_METHODS.map((m) => IPC[m]).sort())
  expect(await h[IPC.sharingSetOn](true)).toMatchObject({ on: true })
  expect(await h[IPC.sharingPickFolder]()).toBe('/x')
  await expect(h[IPC.sharingMemories]('x')).rejects.toThrow('unknown')
  await wait()
  expect(send).toHaveBeenLastCalledWith(IPC.sharingChanged, expect.objectContaining({ on: true }))
})

describe('quitting', () => {
  const app = () => {
    let quit: ((e: { preventDefault(): void }) => void) | null = null
    const a = { on: (_: string, cb: (e: { preventDefault(): void }) => void) => { quit = cb }, quit: vi.fn(() => go()), held: 0 }
    const go = () => quit!({ preventDefault: () => { a.held++ } })
    return Object.assign(a, { go })
  }
  it('waits until it is off the tailnet', async () => {
    const a = app()
    startSharing(a, make())
    await wait(5)
    await host.sharingSetOn(true)
    a.go()
    a.go()
    await vi.waitFor(() => expect(a.quit).toHaveBeenCalledTimes(1))
    expect([a.held, calls.slice(-2)]).toEqual([2, ['unpublish 4321', 'close']])
  })
  it('does not wait when there is nothing to wait for', async () => {
    const a = app()
    startSharing(a, make())
    await wait(5)
    a.go()
    expect([a.held, a.quit.mock.calls.length]).toEqual([0, 0])
  })
  it('does not wait for ever', async () => {
    const a = app()
    startSharing(a, make())
    await wait(5)
    await host.sharingSetOn(true)
    let done: () => void = () => undefined
    tail.takeBack.mockImplementation(() => new Promise<'gone'>((r) => (done = () => r('gone'))))
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    a.go()
    await vi.advanceTimersByTimeAsync(8000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(a.quit).toHaveBeenCalledTimes(1))
    expect(a.held).toBe(1)
    done()
  })
})

describe('the door from the internet', () => {
  let view: DoorView
  let left: SharingOverview['problem']
  let door: { [K in keyof NonNullable<SharingHostDeps['door']>]: ReturnType<typeof vi.fn> }
  const ask = () => ({ guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'kira', rules: rules() }] })
  const withDoor = async () => {
    await start({ door: door as unknown as SharingHostDeps['door'] })
    calls = [] // what may be left from before was put away
  }
  beforeEach(() => {
    view = { state: 'closed', address: null, problem: null }
    left = null
    door = {
      up: vi.fn((s) => void calls.push(s ? 'door up' : 'door up, no server')), down: vi.fn(async () => void calls.push('door down')), look: vi.fn(), wake: vi.fn(),
      view: vi.fn(() => view), left: vi.fn(() => left), isUp: vi.fn(() => false), cancel: vi.fn(), retry: vi.fn(), putAway: vi.fn(async () => undefined),
      prepare: vi.fn(async (make: (a: string) => unknown) => make('https://mac.tail.ts.net'))
    }
  })

  it('is told when sharing goes on and off, when a guest changes, and when the Mac wakes', async () => {
    await withDoor()
    expect(door.up).not.toHaveBeenCalled()
    await host.sharingSetOn(true)
    expect(calls).toEqual(['status', 'listen', 'publish 4321', 'door up'])
    door.look.mockClear()
    await asked()
    expect(door.look).toHaveBeenCalled()
    host.wake()
    expect(door.wake).toHaveBeenCalled()
    await wait()
    calls = []
    await host.sharingSetOn(false)
    expect(calls).toEqual(['door down', 'status', 'unpublish 4321', 'close'])
  })

  it('what is wrong with one does not touch the other', async () => {
    await withDoor()
    tail.publish.mockRejectedValue(new Error('no https'))
    view = { state: 'open', address: 'https://mac.tail.ts.net', problem: null }
    expect(await host.sharingSetOn(true)).toMatchObject({ address: null, problem: { code: 'serve' }, door: view })
    expect(calls).toEqual(['status', 'listen', 'door up']) // it still has its server
    const made = (await host.sharingInvitePublic(ask()))!
    expect(parseInvite(made.invite)).toMatchObject({ url: 'https://mac.tail.ts.net', door: 'public' })
    tail.publish.mockResolvedValue('https://mac.tail.ts.net:8782/')
    view = { state: 'failed', address: null, problem: { code: 'noFreePort', ports: [443] } }
    expect(await host.sharingSetOn(true)).toMatchObject({ address: expect.any(String), problem: null, door: view })
  })

  it('an invite to it waits for it, and may be cancelled by its id', async () => {
    await withDoor()
    await expect(host.sharingInvitePublic(ask())).rejects.toThrow('sharing.off')
    await host.sharingSetOn(true)
    door.prepare.mockResolvedValueOnce(null)
    expect(await host.sharingInvitePublic(ask())).toBeNull()
    expect(book.invites()).toEqual([])
    const { id } = (await host.sharingInvitePublic(ask()))!
    expect(book.invites()).toMatchObject([{ id, door: 'public' }])
    await host.sharingCancelInvite(id)
    expect(book.invites()).toEqual([])
    await host.sharingCancelPrepare()
    await host.sharingDoorRetry()
    expect([door.cancel, door.retry].map((f) => f.mock.calls.length)).toEqual([1, 1])
  })

  it('what it left behind is told, after what is wrong now', async () => {
    await withDoor()
    left = { code: 'otherAccount', text: 'x' }
    expect(await host.sharingSetOn(true)).toMatchObject({ problem: left })
    state = { ...HERE, running: false }
    expect(await host.sharingSetOn(true)).toMatchObject({ problem: { code: 'tailscaleOff' }, also: left })
    await host.sharingPutAway()
    expect(door.putAway).toHaveBeenCalled()
  })

  it('where there is none, there is no word of it', async () => {
    await start()
    expect(await host.sharingSetOn(true)).not.toHaveProperty('door')
    await expect(host.sharingInvitePublic(ask())).rejects.toThrow('sharing.unavailable')
  })
})
