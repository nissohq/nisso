// @vitest-environment node
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Share } from '../../shared/sharing'
import type { GuestToolCall, GuestToolOutcome, OfferedServer } from '../../shared/sharing-protocol'
import { GuestTools, type GuestToolsDeps } from './guest-tools'

const A = '0123456789abcdef'
const B = 'fedcba9876543210'
const share = (id: string): Share => ({ id, profile: `share-${id}`, guestId: 'g', state: 'ready', guestMcp: true } as unknown as Share)

const CAL: OfferedServer = {
  name: 'cal',
  tools: [
    { name: 'read', description: 'Reads the calendar', inputSchema: { type: 'object', properties: { day: { type: 'string' } } }, readOnly: true },
    { name: 'write', description: 'Writes it', inputSchema: { type: 'object' }, readOnly: false }
  ]
}

let allowed: Set<string>
let marks: Set<string>
let keys: Map<string, string>
let relay: ReturnType<typeof vi.fn<GuestToolsDeps['relay']>>
let tools: GuestTools
const cleanups: (() => Promise<unknown>)[] = []

const deps = (): GuestToolsDeps => ({
  share: (id) => (allowed.has(id) ? share(id) : null),
  marked: (profile, session) => marks.has(`${profile}/${session}`),
  // `<share>:<session>/<turn>`: of that share only; `<session>/<turn>`: of any.
  turnKey: (share, session, turn) => keys.get(`${share}:${session}/${turn}`) ?? keys.get(`${session}/${turn}`) ?? null,
  relay: (s, call, signal) => relay(s, call, signal)
})

async function start(o?: ConstructorParameters<typeof GuestTools>[1]): Promise<GuestTools> {
  const t = new GuestTools(deps(), o)
  await t.start()
  cleanups.push(() => t.close())
  return t
}

beforeEach(async () => {
  allowed = new Set([A, B])
  marks = new Set([`share-${A}/s1`, `share-${B}/s1`])
  keys = new Map([['s1/t1', 'k1']])
  relay = vi.fn<GuestToolsDeps['relay']>(async () => ({ ok: true, text: 'done', isError: false, dropped: 0 }))
  tools = await start()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined)
  vi.restoreAllMocks()
})

interface EngineClient {
  client: Client
  changed: number
}

async function connect(url: string, secret: string): Promise<EngineClient> {
  const h: EngineClient = { client: new Client({ name: 'engine', version: '1' }), changed: 0 }
  h.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    h.changed++
  })
  await h.client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }))
  cleanups.push(() => h.client.close())
  return h
}
const open = async (t: GuestTools, id: string): Promise<EngineClient> => {
  const e = t.endpointFor(id)!
  return connect(e.url, e.secret)
}

const until = async (ok: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('waited in vain')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })

/** A raw request: the status and the body. */
function raw(url: string, headers: Record<string, string>, o: { method?: string; host?: string } = {}): Promise<{ status: number; body: string; session?: string }> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: o.method ?? 'POST', setHost: o.host === undefined,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(o.host !== undefined ? { host: o.host } : {}), ...headers } },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => (body += c))
        const session = res.headers['mcp-session-id']
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, session: typeof session === 'string' ? session : undefined }))
      }
    )
    req.on('error', reject)
    req.end(o.method === undefined || o.method === 'POST' ? INIT : undefined)
  })
}

/** A POST with this body: the status. */
function post(url: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end(body)
  })
}

type Result = { content: { type: string; text: string }[]; isError?: boolean }
const call = async (h: EngineClient, name: string, args: Record<string, unknown>): Promise<Result> =>
  (await h.client.callTool({ name, arguments: args })) as Result
const TURN = { _nisso_turn: { session: 's1', turn: 't1' } }

describe('the endpoint', () => {
  it('listens on 127.0.0.1 only after start, gives a fresh secret at each ask, and nothing after close', async () => {
    const t = new GuestTools(deps())
    expect(t.endpointFor(A)).toBeNull()
    await t.start()
    const e1 = t.endpointFor(A)!
    const e2 = t.endpointFor(A)!
    expect(e1.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/guest-tools/${A}$`))
    expect(new URL(e1.url).search).toBe('')
    for (const e of [e1, e2]) expect(e.secret).toMatch(/^[A-Za-z0-9_-]{32,256}$/)
    expect(e1.secret).not.toBe(e2.secret)
    await t.close()
    expect(t.endpointFor(A)).toBeNull()
    await expect(raw(e1.url, { authorization: `Bearer ${e2.secret}` })).rejects.toThrow()
  })

  it('keeps out a wrong path, a wrong or old secret, any Origin and any other Host, all alike', async () => {
    const old = tools.endpointFor(A)!
    const e = tools.endpointFor(A)!
    const other = tools.endpointFor(B)!
    const port = new URL(e.url).port
    const bearer = { authorization: `Bearer ${e.secret}` }
    const bad = [
      await raw(`http://127.0.0.1:${port}/guest-tools/${A}x`, bearer),
      await raw(`http://127.0.0.1:${port}/guest-tools/${A}/`, bearer),
      await raw(`http://127.0.0.1:${port}/guest-tools/${A}?a=1`, bearer),
      await raw(`http://127.0.0.1:${port}/guest-tools`, bearer),
      await raw(`http://127.0.0.1:${port}/mcp/${A}`, bearer),
      await raw(e.url, {}),
      await raw(e.url, { authorization: `Bearer ${old.secret}` }),
      await raw(e.url, { authorization: `Bearer ${other.secret}` }),
      await raw(e.url, { authorization: e.secret }),
      await raw(`http://127.0.0.1:${port}/guest-tools/1111111111111111`, bearer),
      await raw(e.url, { ...bearer, origin: 'http://127.0.0.1' }),
      await raw(e.url, bearer, { host: `localhost:${port}` }),
      await raw(e.url, bearer, { host: '127.0.0.1' }),
      await raw(e.url, bearer, { method: 'GET' })
    ]
    for (const r of bad) {
      expect([401, 403, 404]).toContain(r.status)
      expect(r.body).toBe('')
    }
    // and the right one comes in
    expect((await raw(e.url, bearer)).status).toBe(200)
  })

  it('keeps the secret over a check that stops nothing, and refuses the one of a start before, also in its session', async () => {
    tools.setOffer(A, [CAL])
    const e = tools.endpointFor(A)!
    const h = await connect(e.url, e.secret)
    expect(tools.endpointFor(A, { fresh: false })).toEqual(e)
    expect((await h.client.listTools()).tools).toHaveLength(2)
    const again = await connect(e.url, e.secret) // an engine that runs opens a session again
    expect((await again.client.listTools()).tools).toHaveLength(2)
    const now = tools.endpointFor(A, { fresh: true })!
    expect(now.secret).not.toBe(e.secret)
    await expect(h.client.listTools()).rejects.toThrow()
    await expect(connect(e.url, e.secret)).rejects.toThrow()
    expect((await (await connect(now.url, now.secret)).client.listTools()).tools).toHaveLength(2)
  })

  it('keeps at most 8 sessions of a share: the oldest idle one goes first', async () => {
    const e = tools.endpointFor(A)!
    const bearer = { authorization: `Bearer ${e.secret}` }
    const engine = await connect(e.url, e.secret) // the oldest, with its stream open
    await until(() => engine.changed === 1)
    const idle: string[] = []
    for (let i = 0; i < 8; i++) {
      idle.push((await raw(e.url, bearer)).session!)
      await new Promise((r) => setTimeout(r, 2))
    }
    await new Promise((r) => setTimeout(r, 20))
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })
    const status = (sid: string) => post(e.url, { ...bearer, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' }, ping)
    expect(await status(idle[0])).toBe(404)
    for (const sid of idle.slice(1)) expect(await status(sid)).toBe(200)
    expect(await engine.client.listTools()).toEqual({ tools: [] })
  })

  it('forgets the offers and the secrets when it closes; a new start gives new secrets', async () => {
    tools.setOffer(A, [CAL])
    const before = tools.endpointFor(A)!
    await tools.close()
    await tools.start()
    const after = tools.endpointFor(A, { fresh: false })!
    expect(after.secret).not.toBe(before.secret)
    expect((await (await connect(after.url, after.secret)).client.listTools()).tools).toEqual([])
  })

  it("forgets an engine session that went quiet; whoever holds the secret in force opens a new one", async () => {
    const t = await start({ idleMs: 30 })
    const e = t.endpointFor(A)!
    const bearer = { authorization: `Bearer ${e.secret}` }
    const { session } = await raw(e.url, bearer)
    expect(session).toEqual(expect.any(String))
    await new Promise((r) => setTimeout(r, 150))
    expect(await raw(e.url, { ...bearer, 'mcp-session-id': session! })).toEqual({ status: 404, body: '', session: undefined })
    t.endpointFor(A)
    expect((await raw(e.url, { ...bearer, 'mcp-session-id': session! })).status).toBe(401)
  })
})

describe('tools/list', () => {
  it("gives <server>_<tool>, the guest's words and schema, and the read-only hint", async () => {
    expect(tools.setOffer(A, [CAL])).toBe(2)
    const h = await open(tools, A)
    const listed = (await h.client.listTools()).tools
    expect(listed).toEqual([
      { name: 'cal_read', description: 'Reads the calendar', inputSchema: { type: 'object', properties: { day: { type: 'string' } } }, annotations: { readOnlyHint: true } },
      { name: 'cal_write', description: 'Writes it', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }
    ])
  })

  it('cuts a name to 64 and makes it unique', async () => {
    const long = 'x'.repeat(40)
    const t = (name: string) => ({ name, description: '', inputSchema: {}, readOnly: false })
    expect(tools.setOffer(A, [
      { name: long, tools: [t(`${'y'.repeat(30)}a`), t(`${'y'.repeat(30)}b`)] },
      { name: 'a_b', tools: [t('c')] },
      { name: 'a', tools: [t('b_c')] }
    ])).toBe(4)
    const names = (await (await open(tools, A)).client.listTools()).tools.map((x) => x.name)
    expect(names).toHaveLength(4)
    expect(new Set(names).size).toBe(4)
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(names[0]).toBe(`${long}_${'y'.repeat(23)}`)
    expect(names[2]).toBe('a_b_c')
  })

  it('is empty without an offer, and while the share may not use them', async () => {
    const h = await open(tools, A)
    expect((await h.client.listTools()).tools).toEqual([])
    tools.setOffer(A, [CAL])
    allowed.delete(A)
    expect((await h.client.listTools()).tools).toEqual([])
  })

  it("tells each engine that the list changed: as its stream opens, and at every new offer", async () => {
    const h = await open(tools, A)
    const other = await open(tools, B)
    await until(() => h.changed === 1 && other.changed === 1)
    tools.setOffer(A, [CAL])
    await until(() => h.changed === 2)
    expect((await h.client.listTools()).tools).toHaveLength(2)
    tools.clear(A)
    await until(() => h.changed === 3)
    expect((await h.client.listTools()).tools).toEqual([])
    expect(other.changed).toBe(1)
  })

  it("two shares: neither's secret opens the other's path, nor does one see the other's tools", async () => {
    tools.setOffer(A, [CAL])
    tools.setOffer(B, [{ name: 'notes', tools: [CAL.tools[0]] }])
    const a = tools.endpointFor(A)!
    const b = tools.endpointFor(B)!
    await expect(connect(a.url, b.secret)).rejects.toThrow()
    await expect(connect(b.url, a.secret)).rejects.toThrow()
    const hb = await connect(b.url, b.secret)
    expect((await hb.client.listTools()).tools.map((x) => x.name)).toEqual(['notes_read'])
    const r = await call(hb, 'cal_read', TURN)
    expect(r.isError).toBe(true)
    expect(relay).not.toHaveBeenCalled()
  })
})

describe('tools/call', () => {
  it("relays the call within the guest's turn, without the turn's stamp", async () => {
    tools.setOffer(A, [CAL])
    const h = await open(tools, A)
    const r = await call(h, 'cal_read', { day: 'mon', ...TURN })
    expect(r).toEqual({ content: [{ type: 'text', text: 'done' }], isError: false })
    expect(relay).toHaveBeenCalledTimes(1)
    const [id, c, signal] = relay.mock.calls[0]
    expect(id).toBe(A)
    expect(c).toEqual({ id: expect.any(String), session: 's1', key: 'k1', server: 'cal', tool: 'read', args: { day: 'mon' } })
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  it('refuses, and relays nothing, without a stamp, a mark, a turn of the guest, an offer, or a share that may', async () => {
    tools.setOffer(A, [CAL])
    const h = await open(tools, A)
    const refused = async (name: string, args: Record<string, unknown>): Promise<void> => {
      const r = await call(h, name, args)
      expect(r.isError).toBe(true)
      expect(r.content).toEqual([{ type: 'text', text: expect.any(String) }])
    }
    await refused('cal_read', { day: 'mon' })
    for (const bad of [null, 'x', [], {}, { session: 's1' }, { session: '', turn: 't1' }, { session: 's1', turn: 1 }, { session: 's1', turn: 'x'.repeat(300) }])
      await refused('cal_read', { _nisso_turn: bad })
    keys.set('s2/t1', 'k2')
    await refused('cal_read', { _nisso_turn: { session: 's2', turn: 't1' } }) // not marked: the turn's hook did not run
    marks.add(`share-${A}/s2`)
    await refused('cal_read', { _nisso_turn: { session: 's2', turn: 't2' } }) // no turn of the guest's
    await refused('cal_nope', TURN)
    await refused('cal_read', { ...TURN, big: 'x'.repeat(100_001) })
    allowed.delete(A)
    expect((await call(h, 'cal_read', TURN)).content[0].text).toMatch(/not connected/)
    expect(relay).not.toHaveBeenCalled()
  })

  it("gives the guest's refusal and failure in plain words", async () => {
    tools.setOffer(A, [CAL])
    const h = await open(tools, A)
    relay.mockResolvedValueOnce({ ok: true, text: 'it broke', isError: true, dropped: 0 })
    expect(await call(h, 'cal_read', TURN)).toEqual({ content: [{ type: 'text', text: 'it broke' }], isError: true })
    for (const reason of ['refused', 'notOffered', 'notInTurn', 'failed', 'timeout', 'gone'] as const) {
      relay.mockResolvedValueOnce({ ok: false, reason })
      const r = await call(h, 'cal_read', TURN)
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toMatch(/^[A-Z][^{}]+\.$/)
    }
    relay.mockRejectedValueOnce(new Error('secret detail'))
    const r = await call(h, 'cal_read', TURN)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).not.toContain('secret detail')
  })

  it('ends with an error when the guest does not answer in time, and tells the relay to stop', async () => {
    const t = await start({ relayMs: 50 })
    t.setOffer(A, [CAL])
    let signal: AbortSignal | null = null
    relay.mockImplementationOnce((_s, _c, sig) => {
      signal = sig
      return new Promise<GuestToolOutcome>(() => undefined)
    })
    const r = await call(await open(t, A), 'cal_read', TURN)
    expect(r.isError).toBe(true)
    expect(signal!.aborted).toBe(true)
  })

  it('tells the relay to stop when the engine gives up the call', async () => {
    tools.setOffer(A, [CAL])
    relay.mockImplementationOnce(() => new Promise<GuestToolOutcome>(() => undefined))
    const h = await open(tools, A)
    const stop = new AbortController()
    const waiting = h.client.callTool({ name: 'cal_read', arguments: TURN }, undefined, { signal: stop.signal }).catch(() => 'given up')
    await until(() => relay.mock.calls.length === 1)
    stop.abort()
    expect(await waiting).toBe('given up')
    await until(() => relay.mock.calls[0][2].aborted)
  })

  it('waits 270 s by default', () => {
    expect(GuestTools.RELAY_MS).toBe(270_000)
  })

  it("ends a waiting call at once when the share's offer is cleared", async () => {
    tools.setOffer(A, [CAL])
    tools.setOffer(B, [CAL])
    const signals: AbortSignal[] = []
    relay.mockImplementation((_s, _c, sig) => {
      signals.push(sig)
      return new Promise<GuestToolOutcome>(() => undefined)
    })
    const a = call(await open(tools, A), 'cal_read', TURN)
    const b = call(await open(tools, B), 'cal_read', TURN)
    await until(() => signals.length === 2)
    tools.clear(A)
    expect((await a).isError).toBe(true)
    expect(signals.map((s) => s.aborted)).toEqual([true, false])
    tools.clear(B)
    expect((await b).isError).toBe(true)
  })

  it('close ends every engine session and every call', async () => {
    tools.setOffer(A, [CAL])
    relay.mockImplementation(() => new Promise<GuestToolOutcome>(() => undefined))
    const e = tools.endpointFor(A)!
    const h = await connect(e.url, e.secret)
    const waiting = call(h, 'cal_read', TURN)
    await until(() => relay.mock.calls.length === 1)
    await tools.close()
    expect(relay.mock.calls[0][2].aborted).toBe(true)
    expect((await waiting).isError).toBe(true)
    await expect(raw(e.url, { authorization: `Bearer ${e.secret}` })).rejects.toThrow()
  })
})

describe('forget', () => {
  it("drops the share's secret, sessions and offer, ends its calls, and leaves the other shares be", async () => {
    tools.setOffer(A, [CAL])
    tools.setOffer(B, [CAL])
    relay.mockImplementation((_s, _c, sig) => new Promise<GuestToolOutcome>((r) => sig.addEventListener('abort', () => r({ ok: false, reason: 'gone' }))))
    const e = tools.endpointFor(A)!
    const h = await connect(e.url, e.secret)
    const b = await open(tools, B)
    const waiting = call(h, 'cal_read', TURN)
    await until(() => relay.mock.calls.length === 1)
    tools.forget(A)
    expect(relay.mock.calls[0][2].aborted).toBe(true)
    expect((await waiting).isError).toBe(true)
    expect(tools.known()).toEqual([B])
    expect((await raw(e.url, { authorization: `Bearer ${e.secret}` })).status).toBe(401)
    expect((await b.client.listTools()).tools).not.toEqual([])
    const again = tools.endpointFor(A, { fresh: false })!
    expect(again.secret).not.toBe(e.secret)
    expect((await (await connect(again.url, again.secret)).client.listTools()).tools).toEqual([]) // the guest offers again
  })
})

describe('the call that is relayed', () => {
  it("is tied to a turn of the share whose endpoint got it: another share's turn is refused", async () => {
    keys.clear()
    keys.set(`${A}:s1/t1`, 'kA')
    tools.setOffer(A, [CAL])
    tools.setOffer(B, [CAL])
    const viaB = await call(await open(tools, B), 'cal_read', TURN)
    expect(viaB.isError).toBe(true)
    expect(relay).not.toHaveBeenCalled()
    await call(await open(tools, A), 'cal_read', TURN)
    expect(relay.mock.calls.map((c) => [c[0], c[1].key])).toEqual([[A, 'kA']])
  })

  it('carries at most a result of text back to the engine', async () => {
    tools.setOffer(A, [CAL])
    relay.mockResolvedValueOnce({ ok: true, text: 'é'.repeat(1_000_005), isError: false, dropped: 0 })
    const r = await call(await open(tools, A), 'cal_read', TURN)
    expect(r.content[0].text).toHaveLength(1_000_000)
  })

  it('final review, Minor 4: tells the bot how many non-text parts were left out, within the limit', async () => {
    tools.setOffer(A, [CAL])
    const h = await open(tools, A)
    relay.mockResolvedValueOnce({ ok: true, text: 'a cat', isError: false, dropped: 2 })
    expect(await call(h, 'cal_read', TURN)).toEqual({ content: [{ type: 'text', text: 'a cat\n[2 non-text parts left out]' }], isError: false })
    relay.mockResolvedValueOnce({ ok: true, text: '', isError: false, dropped: 1 })
    expect((await call(h, 'cal_read', TURN)).content[0].text).toBe('[1 non-text part left out]')
    relay.mockResolvedValueOnce({ ok: true, text: 'é'.repeat(1_000_005), isError: false, dropped: 3 })
    const long = (await call(h, 'cal_read', TURN)).content[0].text as string
    expect(long).toHaveLength(1_000_000)
    expect(long.endsWith('\n[3 non-text parts left out]')).toBe(true)
  })

  it('has an id of its own each time', async () => {
    tools.setOffer(A, [CAL])
    const h = await open(tools, A)
    await call(h, 'cal_read', TURN)
    await call(h, 'cal_read', TURN)
    const ids = relay.mock.calls.map((c) => (c[1] as GuestToolCall).id)
    expect(new Set(ids).size).toBe(2)
  })
})
