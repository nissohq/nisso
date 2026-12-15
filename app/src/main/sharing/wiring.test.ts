// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Share } from '../../shared/sharing'
import { GUEST_MCP_LIMITS, type GuestToolCall, type GuestToolOutcome, type OfferedServer } from '../../shared/sharing-protocol'
import { isolateHome, tempUserData } from '../engine/fixtures'
import type { Engine } from '../engine/types'
import type { GuestServer } from './guest-server'
import { createSharing, guestToolsSwitch, GuestToolsSlot, macosMajor } from './wiring'

const ID = '0123456789abcdef'
let userData: string
let touched: string[]
let pid: number | null
let changed: () => void

/** Anything that is asked of the engine is written down. */
const asked = (what: string) => new Proxy({}, { get: (_t, k) => () => { touched.push(`${what}.${String(k)}`); throw new Error('asked') } })
const engine = {
  mode: 'builtin', status: () => 'degraded', coreHealthy: () => false, servePid: () => pid,
  on: () => () => undefined,
  onServe: (cb: () => void) => { changed = cb; return () => undefined }
} as unknown as Engine
const make = () =>
  createSharing({ userData, engine, http: asked('http') as never, chat: asked('chat') as never, memoryBackend: () => 'nisso', systemVersion: () => '27.0' })
const settle = () => new Promise((r) => setTimeout(r, 30))
const state = () => JSON.parse(fs.readFileSync(join(userData, 'sharing.json'), 'utf8')).shares[0]

beforeEach(() => {
  isolateHome()
  userData = tempUserData()
  touched = []
  pid = null
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('createSharing', () => {
  it('does nothing at all without a sharing.json', async () => {
    const before = (fs.readdirSync(userData, { recursive: true }) as string[]).sort()
    const sharing = make()
    pid = 42
    changed()
    await settle()
    expect(touched).toEqual([])
    expect((fs.readdirSync(userData, { recursive: true }) as string[]).sort()).toEqual(before)
    expect(sharing.list()).toEqual([])
  })
  it('locks a share profile that it knows nothing of', async () => {
    const lost = join(userData, 'engine/home/profiles', `share-${ID}`)
    fs.mkdirSync(lost, { recursive: true })
    make()
    await settle()
    expect(JSON.parse(fs.readFileSync(join(lost, 'nisso-share.json'), 'utf8'))).toMatchObject({ tools: [], mcpServers: [] })
    expect(fs.existsSync(join(userData, 'sharing.json'))).toBe(false)
  })
  it('makes no share ready by itself, and checks it each time the engine comes up', async () => {
    fs.writeFileSync(join(userData, 'sharing.json'), JSON.stringify({ version: 1, usedIds: [], shares: [{
      id: ID, guestId: 'g', sourceProfile: 'gone', profile: `share-${ID}`, revision: 1, state: 'ready', reason: null,
      memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 1
    }] }))
    make()
    await settle()
    expect(state()).toMatchObject({ state: 'stopped', reason: expect.stringContaining('notChecked') })
    changed() // not up yet
    await settle()
    expect(state().reason).toContain('notChecked')
    pid = 42 // the gateway does not matter
    changed()
    await settle()
    expect(state()).toMatchObject({ state: 'stopped', reason: expect.stringContaining('engineOld') })
  })
})

it.each([['27.0.1', 27], ['14.0', 14], ['', null], [undefined, null], ['x', null]])('macosMajor %s', (v, n) => {
  expect(macosMajor(v)).toBe(process.platform === 'darwin' ? n : null)
})

describe("the endpoint of the guests' own tools", () => {
  const SHARE = { id: ID, guestId: 'g', profile: `share-${ID}`, state: 'ready', guestMcp: false } as Share
  const FRESH = { fresh: true }
  const CAL: OfferedServer = { name: 'cal', tools: [{ name: 'read', description: '', inputSchema: {}, readOnly: true }] }
  let on: boolean
  let unreadable: boolean
  let guestState: string
  let connected: boolean
  let rows: Share[]
  let told: (() => void)[]
  let checkPending: ReturnType<typeof vi.fn<() => Promise<void>>>
  let slot: GuestToolsSlot
  let sw: ReturnType<typeof guestToolsSwitch>
  let keyOf: ReturnType<typeof vi.fn<(share: string, session: string, turn: string) => string | null>>
  let relayed: ReturnType<typeof vi.fn<(share: string, call: GuestToolCall, signal: AbortSignal) => Promise<GuestToolOutcome>>>
  const server = {
    port: 1, connected: () => connected, drop: () => undefined, close: async () => undefined,
    openPublic: async (port) => port, closePublic: async () => undefined, turnKey: (...a: [string, string, string]) => keyOf(...a), relay: (...a: [string, GuestToolCall, AbortSignal]) => relayed(...a)
  } as GuestServer
  const tell = () => told.forEach((cb) => cb())
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; !ok(); i++) {
      if (i > 200) throw new Error('waited in vain')
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  beforeEach(() => {
    on = true
    unreadable = false
    guestState = 'active'
    connected = true
    keyOf = vi.fn(() => null)
    relayed = vi.fn(async () => ({ ok: false, reason: 'gone' }) as const)
    rows = [{ ...SHARE }]
    told = []
    checkPending = vi.fn<() => Promise<void>>(async () => undefined)
    slot = new GuestToolsSlot()
    sw = guestToolsSwitch({
      book: { isOn: () => { if (unreadable) throw new Error('unreadable'); return on }, guests: () => [{ id: 'g', state: guestState }] as never, onChange: (cb: (g: string | null) => void) => { told.push(() => cb(null)); return () => undefined } },
      shares: { list: () => rows, get: (id: string) => rows.find((s) => s.id === id) ?? null, onChange: (cb: (id: string) => void) => { told.push(() => cb(ID)); return () => undefined }, checkPending },
      slot,
      marked: () => true
    })
  })
  afterEach(async () => {
    unreadable = false
    on = false
    tell()
    await until(() => slot.tools === null)
  })

  it("listens only once the guests' server is up, sharing is on and a share allows them; then the waiting shares start", async () => {
    rows[0].guestMcp = true
    await settle()
    expect(slot.endpointFor(ID, FRESH)).toBeNull() // no guests' server yet
    rows[0].guestMcp = false
    sw.serverUp(server)
    await settle()
    expect(slot.endpointFor(ID, FRESH)).toBeNull()
    expect(checkPending).not.toHaveBeenCalled()
    rows[0].guestMcp = true
    tell()
    await until(() => slot.tools !== null)
    expect(checkPending).toHaveBeenCalledTimes(1)
    const e = slot.endpointFor(ID, FRESH)!
    expect(e.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/guest-tools\//)
    on = false // sharing off
    tell()
    await until(() => slot.tools === null)
    expect(slot.endpointFor(ID, FRESH)).toBeNull()
    await expect(fetch(e.url, { method: 'POST' })).rejects.toThrow()
  })

  it('stays as it is while it cannot be told whether sharing is on', async () => {
    rows[0].guestMcp = true
    sw.serverUp(server)
    await until(() => slot.tools !== null)
    const e = slot.endpointFor(ID, FRESH)!
    unreadable = true
    tell()
    await settle()
    expect(slot.endpointFor(ID, { fresh: false })).toEqual(e) // same port, same secret
    unreadable = false
    on = false
    tell()
    await until(() => slot.tools === null)
    unreadable = true
    on = true
    tell()
    await settle()
    expect(slot.tools).toBeNull()
  })

  it('closes when no share allows them any more', async () => {
    rows[0].guestMcp = true
    sw.serverUp(server)
    await until(() => slot.tools !== null)
    rows[0].state = 'ending'
    tell()
    await until(() => slot.tools === null)
  })

  it('serves a share only while it is ready and allows them, and its guest is in and connected', async () => {
    rows[0].guestMcp = true
    sw.serverUp(server)
    await until(() => slot.tools !== null)
    sw.tools.setOffer(ID, [CAL])
    const e = slot.endpointFor(ID, FRESH)!
    const client = new Client({ name: 'engine', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers: { Authorization: `Bearer ${e.secret}` } } }))
    const count = async () => (await client.listTools()).tools.length
    expect(await count()).toBe(1)
    connected = false
    expect(await count()).toBe(0)
    connected = true
    guestState = 'suspended'
    expect(await count()).toBe(0)
    guestState = 'active'
    on = false
    expect(await count()).toBe(0)
    on = true
    rows[0].state = 'stopped'
    expect(await count()).toBe(0)
    rows[0].state = 'ready'
    expect(await count()).toBe(1)
    // A turn that no message of the guest's started: nothing goes out.
    const r = await client.callTool({ name: 'cal_read', arguments: { _nisso_turn: { session: 's', turn: 't' } } })
    expect(r.isError).toBe(true)
    expect(keyOf).toHaveBeenCalledWith(ID, 's', 't')
    expect(relayed).not.toHaveBeenCalled()
    await client.close()
  })

  const engineClient = async (e: { url: string; secret: string }) => {
    const client = new Client({ name: 'engine', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers: { Authorization: `Bearer ${e.secret}` } } }))
    return client
  }

  it("ties a call to the guest's turn through the guests' server, and passes on at most a result's worth of text", async () => {
    rows[0].guestMcp = true
    sw.serverUp(server)
    await until(() => slot.tools !== null)
    sw.tools.setOffer(ID, [CAL])
    const client = await engineClient(slot.endpointFor(ID, FRESH)!)
    keyOf.mockReturnValue('k1')
    relayed.mockResolvedValue({ ok: true, text: 'x'.repeat(GUEST_MCP_LIMITS.result + 10), isError: false, dropped: 0 })
    const r = await client.callTool({ name: 'cal_read', arguments: { day: 1, _nisso_turn: { session: 's', turn: 't' } } })
    expect(keyOf).toHaveBeenCalledWith(ID, 's', 't')
    expect(relayed).toHaveBeenCalledWith(ID, expect.objectContaining({ session: 's', key: 'k1', server: 'cal', tool: 'read', args: { day: 1 } }), expect.any(AbortSignal))
    expect(r.isError).toBe(false)
    expect((r.content as { text: string }[])[0].text).toHaveLength(GUEST_MCP_LIMITS.result)
    await client.close()
  })

  describe('what a share holds at the endpoint goes', () => {
    const at = async () => {
      rows[0].guestMcp = true
      sw.serverUp(server)
      await until(() => slot.tools !== null)
      sw.tools.setOffer(ID, [CAL])
      const e = slot.endpointFor(ID, FRESH)!
      return { e, client: await engineClient(e) }
    }
    const status = (e: { url: string; secret: string }) =>
      fetch(e.url, { method: 'POST', headers: { Authorization: `Bearer ${e.secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' }).then((r) => r.status)

    it.each([
      ['the share stops', () => { rows[0] = { ...rows[0], state: 'stopped', reason: null } }],
      ['it ends', () => { rows[0] = { ...rows[0], state: 'ending' }; rows.push({ ...SHARE, id: 'fedcba9876543210', guestMcp: true }) }],
      ['it is gone', () => { rows = [{ ...SHARE, id: 'fedcba9876543210', guestMcp: true }] }],
      ['it no longer allows them', () => { rows[0] = { ...rows[0], state: 'stopped', reason: 'x', guestMcp: false }; rows.push({ ...SHARE, id: 'fedcba9876543210', guestMcp: true }) }],
      ['the guest is suspended', () => { guestState = 'suspended' }],
      ['the guest is revoked', () => { guestState = 'ending' }]
    ])('when %s: secret, sessions and offer', async (_, how) => {
      const { e, client } = await at()
      let waiting!: AbortSignal
      keyOf.mockReturnValue('k1')
      relayed.mockImplementation((_s, _c, signal) => new Promise((r) => { waiting = signal; signal.addEventListener('abort', () => r({ ok: false, reason: 'gone' })) }))
      const call = client.callTool({ name: 'cal_read', arguments: { _nisso_turn: { session: 's', turn: 't' } } })
      await until(() => waiting !== undefined)
      how()
      tell()
      expect(waiting.aborted).toBe(true)
      expect((await call).isError).toBe(true)
      expect(sw.tools.known()).not.toContain(ID)
      expect(await status(e)).toBe(401)
      await client.close().catch(() => undefined)
    })

    it('not while it is only checked again: the engine that runs keeps its secret', async () => {
      const { e, client } = await at()
      rows[0] = { ...rows[0], state: 'stopped', reason: 'sharing.notChecked' }
      tell()
      rows[0] = { ...rows[0], state: 'ready', reason: null }
      tell()
      expect(slot.endpointFor(ID, { fresh: false })).toEqual(e)
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['cal_read'])
      await client.close()
    })
  })
})
