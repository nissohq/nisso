// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Handlers } from '../../../core/remote-handlers'
import { decodeError } from '../../../shared/i18n/errors'
import { IPC } from '../../../shared/ipc'
import { remoteBot, remoteSession, type ToolQuestion } from '../../../shared/sharing-guest'
import { GUEST_MCP_TIMES, parseOffer, type GuestToolCall, type GuestToolOutcome } from '../../../shared/sharing-protocol'
import { Connections } from './connections'
import { FakeClock, FakeHost, HostError, fakeBot, fakeOpened, settle, until } from './fake-host'
import { sharingGuestHandlers } from './ipc'
import { TURN_MAX_MS, TurnWindows } from './mcp-gate'
import { GuestMcp } from './mcp-lend'
import { createRunner, type ToolRunner } from './mcp-runner'
import { routeRemote } from './route'

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))

const FIXTURE = path.join(__dirname, 'fixtures', 'echo-mcp.mjs')
const ENV_SECRET = 'envsecret-' + 'Q7x'.repeat(6)
const ARG_SECRET = '--key=argsecret-' + 'Z9y'.repeat(4)
const HEADER_SECRET = 'headersecret-' + 'H4w'.repeat(6)
const QUERY_SECRET = 'querysecret-' + 'P3v'.repeat(6)
const SECRETS = [ENV_SECRET, ARG_SECRET, HEADER_SECRET, QUERY_SECRET]

const box = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() }
const A = 'aaaa000000000001' // its rules allow the guest's tools
const B = 'bbbb000000000002' // its rules do not
const rob = fakeBot({ share: A, name: 'Rob', rules: { ...fakeBot().rules, guestMcp: true } })
const bea = fakeBot({ share: B, name: 'Bea' })

let dir: string
let home: string
let host: FakeHost
let hosts: FakeHost[]
/** The connection's clock; the gate's and the questions' run apart, so that 30 minutes are no lost socket. */
let clock: FakeClock
let gateClock: FakeClock
let connections: Connections
let windows: TurnWindows
let runner: ToolRunner
let ran: string[]
let budgets: (number | undefined)[]
let started: string[]
let stopped: (string | undefined)[]
let mcp: GuestMcp
let routed: Handlers
let sent: [string, ...unknown[]][]
let logged: string[]
let conn: string
let nextCall = 1
let nextTurn = 1

function config(extra = ''): void {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, '.env'), `ECHO_TOKEN=${ENV_SECRET}\n`)
  fs.writeFileSync(
    path.join(home, 'config.yaml'),
    `mcp_servers:\n  echo:\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FIXTURE)}, ${JSON.stringify(ARG_SECRET)}, "--with-die"]\n    env:\n      TOKEN: \${ECHO_TOKEN}\n  oauthy:\n    url: https://example.com/mcp\n    auth: oauth\n${extra}`
  )
}

const ask = async (ch: string, ...args: unknown[]): Promise<any> => routed[ch](...args)
const codeOf = async (p: unknown): Promise<string | undefined> => Promise.resolve(p).then(() => undefined, (e) => decodeError(e)?.code)
const questions = (): ToolQuestion[] => sent.filter(([ch]) => ch === IPC.guestToolAsk).map(([, q]) => q as ToolQuestion)
const done = (): string[] => sent.filter(([ch]) => ch === IPC.guestToolDone).map(([, id]) => id as string)
const offersTo = (share: string): string[][] => host.offers.filter((o) => o.share === share).map((o) => o.servers.map((s) => s.name))
const state = (c = conn): string | undefined => connections.find(c)?.state

async function join(h: FakeHost): Promise<string> {
  const id = (await connections.guestJoin(h.invite())).id
  h.answer(true)
  clock.advance(3000)
  await until(() => state(id) === 'live')
  return id
}

/** The guest sends a message in this conversation (open on screen), and its turn starts; the key the host got. */
async function turn(session = 's1', h = host, c = conn): Promise<string> {
  await ask(IPC.chatOpen, remoteSession(c, session))
  await ask(IPC.chatSubmit, remoteSession(c, session), 'hi', [])
  await event('message.start', session, h)
  return h.submitted.at(-1)!.key
}

/** The host pushes an event of a conversation; it has arrived when this returns. */
async function event(type: string, session = 's1', h = host): Promise<void> {
  const n = sent.length
  // A message's turn comes with the host's id of it; the engine's own is announced without one.
  h.push({ type: 'chat', session, event: { type, payload: type === 'message.start' ? { turn_id: `t${nextTurn++}` } : { text: 'x' } } })
  await until(() => sent.slice(n).some(([ch, e]) => ch === IPC.chatEvent && (e as { type: string }).type === type))
}

/** A modified host may send anything. */
function call(key: string, o: Partial<GuestToolCall> = {}, share = A, h = host): string {
  const id = `call${nextCall++}`
  h.mcpCall(share, { id, session: 's1', key, server: 'echo', tool: 'echo', args: { text: 'hi' }, ...o })
  return id
}

async function result(id: string, h = host): Promise<GuestToolOutcome> {
  await until(() => h.resultOf(id), `no result for ${id}`)
  return h.resultOf(id)!
}

async function asked(n = questions().length): Promise<ToolQuestion> {
  await until(() => questions().length > n, 'nobody was asked')
  return questions()[n]
}

async function lend(server = 'echo'): Promise<void> {
  const n = host.offers.length
  await mcp.guestLendMcp(conn, server, true)
  await until(() => host.offers.length > n, 'nothing was offered')
}

/** Refused, nothing run, nobody asked. */
async function refused(id: string, reason: string): Promise<void> {
  const n = questions().length
  expect(await result(id)).toEqual({ ok: false, reason })
  await settle(30)
  expect(questions().length).toBe(n)
  expect(ran).toEqual([])
}

/** A new GuestMcp, as at the next start; the route keeps feeding the same windows. */
function make(): void {
  const real = createRunner({ callTimeoutMs: 5000 })
  runner = {
    start: (s) => (started.push(s.name), real.start(s)),
    call: (server, tool, args, signal, o) => (ran.push(`${server}/${tool}`), budgets.push(o?.timeoutMs), real.call(server, tool, args, signal, o)),
    stop: (s) => (stopped.push(s), real.stop(s))
  }
  mcp = new GuestMcp({ connections, windows, runner, home: () => home, userData: dir, send: (ch, ...a) => void sent.push([ch, ...a]), clock: gateClock })
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-mcp-'))
  home = path.join(dir, 'home')
  config()
  host = await FakeHost.start()
  hosts = [host]
  host.hello.bots = [rob, bea]
  host.sessions.set('s1', fakeOpened({ id: 's1', share: A }))
  host.sessions.set('s2', fakeOpened({ id: 's2', share: A }))
  clock = new FakeClock()
  gateClock = new FakeClock()
  sent = []
  ran = []
  budgets = []
  started = []
  stopped = []
  logged = []
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(inspect(a, { depth: 9 })))
  connections = new Connections({
    userData: dir, secretBox: box, dev: true, clock, send: (ch, ...a) => void sent.push([ch, ...a]), saveFile: async () => null, onWake: () => {}
  })
  windows = new TurnWindows(gateClock)
  make()
  const local = Object.fromEntries(Object.values(IPC).map((ch) => [ch, vi.fn(async () => 'local')]))
  routed = routeRemote(local as unknown as Handlers, connections, windows)
  conn = await join(host)
})

afterEach(async () => {
  await mcp.close()
  connections.close()
  for (const h of hosts) await h.stop()
  fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('off means nothing', () => {
  it('no server starts and nothing is offered before the guest lends one', async () => {
    await settle(50)
    expect(started).toEqual([])
    expect(host.routes('POST /guest/rpc/mcpOffer')).toBe(0)
    expect(fs.existsSync(path.join(dir, 'guest-mcp.json'))).toBe(false)
    const v = await mcp.guestOwnMcp(conn)
    expect(v).toEqual({ connection: conn, allowed: true, servers: [{ name: 'echo', lent: false, state: 'off', always: [], alwaysFor: [], tools: 0, leftOut: 0 }], refused: [{ name: 'oauthy', why: 'oauth' }] })
  })

  it('a host none of whose bots allows it: no server starts, and mcpOffer is never called (an old host would end the connection)', async () => {
    host.hello.bots = [bea]
    await connections.guestRetry(conn)
    await until(() => connections.find(conn)!.view().bots.length === 1)
    const v = await mcp.guestLendMcp(conn, 'echo', true)
    expect(v.allowed).toBe(false)
    expect(v.servers[0]).toMatchObject({ lent: true, state: 'off' })
    await settle(80)
    expect(started).toEqual([])
    expect(host.routes('POST /guest/rpc/mcpOffer')).toBe(0)
  })

  it('only the servers that can be lent', async () => {
    expect(await codeOf(mcp.guestLendMcp(conn, 'oauthy', true))).toBe('guest.mcpUnknown')
    expect(await codeOf(mcp.guestLendMcp(conn, 'nothere', true))).toBe('guest.mcpUnknown')
    expect(await codeOf(mcp.guestLendMcp('0000000000000000', 'echo', true))).toBe('guest.unknown')
  })
})

describe('lending', () => {
  it('starts the server and offers its tools to each bot of that host whose rules say guestMcp, and to no other', async () => {
    await lend()
    expect(started).toEqual(['echo'])
    expect(offersTo(A)).toEqual([['echo']])
    expect(offersTo(B)).toEqual([])
    const tools = host.offers[0].servers[0].tools
    expect(tools.find((t) => t.name === 'echo')?.readOnly).toBe(true)
    expect((await mcp.guestOwnMcp(conn)).servers[0]).toEqual({ name: 'echo', lent: true, state: 'on', always: [], alwaysFor: [], tools: tools.length, leftOut: 0 })
    expect(fs.statSync(path.join(dir, 'guest-mcp.json')).mode & 0o777).toBe(0o600)
  })

  it('off: the offer is withdrawn and the server stopped', async () => {
    await lend()
    const v = await mcp.guestLendMcp(conn, 'echo', false)
    expect(v.servers[0]).toMatchObject({ lent: false, state: 'off' })
    expect(offersTo(A)).toEqual([['echo'], []])
    expect(stopped).toContain('echo')
  })

  it('the connection drops: servers stop and the turns are dropped; back again: started and offered again', async () => {
    await lend()
    const key = await turn()
    await host.stop()
    await until(() => state() !== 'live')
    await until(() => stopped.includes('echo'), 'not stopped')
    expect(windows.holds(conn, 's1', key, A)).toBe(false)
    await host.listen()
    await connections.guestRetry(conn)
    await until(() => state() === 'live')
    await until(() => offersTo(A).length === 2, 'not offered again')
    expect(started).toEqual(['echo', 'echo'])
    // What was asked before the break does not run after it.
    await refused(call(key), 'notInTurn')
  })

  it('the host asks again for an offer when the bot is ready again', async () => {
    await lend()
    host.hello.bots = [{ ...rob, state: 'stopped' }, bea]
    host.push({ type: 'changed' })
    await until(() => connections.find(conn)!.view().bots[0].state === 'stopped')
    await until(() => stopped.includes('echo'), 'not stopped') // no bot of a live host allows it now
    host.hello.bots = [rob, bea]
    host.push({ type: 'changed' })
    await settle(30)
    clock.advance(1000) // the guest asks for news once a second at most
    await until(() => offersTo(A).length === 2, 'not offered again')
    expect(offersTo(A)).toEqual([['echo'], ['echo']])
  })

  it('guestForget removes its entry from guest-mcp.json', async () => {
    await lend()
    expect(fs.readFileSync(path.join(dir, 'guest-mcp.json'), 'utf8')).toContain(conn)
    await connections.guestForget(conn)
    await until(() => stopped.includes('echo'))
    expect(fs.existsSync(path.join(dir, 'guest-mcp.json'))).toBe(false)
  })

  it('a guest-mcp.json that cannot be read is an error, and lends nothing', async () => {
    await mcp.close()
    fs.writeFileSync(path.join(dir, 'guest-mcp.json'), '{broken')
    make()
    expect(await codeOf(mcp.guestOwnMcp(conn))).toBe('guest.mcpBroken')
    expect(await codeOf(mcp.guestLendMcp(conn, 'echo', true))).toBe('guest.mcpBroken')
    expect(fs.readFileSync(path.join(dir, 'guest-mcp.json'), 'utf8')).toBe('{broken')
  })

  it('what was lent is lent again at the next start', async () => {
    await lend()
    await mcp.close()
    make()
    await until(() => offersTo(A).length === 2, 'not offered at start')
    expect(offersTo(A)).toEqual([['echo'], ['echo']])
    expect(started).toEqual(['echo', 'echo'])
  })

  it('stop() of every server when it closes (before-quit)', async () => {
    await lend()
    await mcp.close()
    expect(stopped).toContain(undefined)
  })
})

describe('A13: refused, nothing run, nobody asked', () => {
  beforeEach(async () => {
    await lend()
  })

  it('a call with no submit of this app in that session', async () => {
    await refused(call('made-up'), 'notInTurn')
  })

  it('a key this app never sent', async () => {
    await turn()
    await refused(call('another-key'), 'notInTurn')
  })

  it('the key of another session', async () => {
    const key = await turn('s2')
    await refused(call(key, { session: 's1' }), 'notInTurn')
  })

  it('after message.complete for it', async () => {
    const key = await turn()
    await event('message.complete')
    await refused(call(key), 'notInTurn')
  })

  it('after an error, a readonly or a forwarded event', async () => {
    for (const type of ['error', 'readonly', 'forwarded']) {
      const key = await turn()
      await event(type)
      await refused(call(key), 'notInTurn')
    }
  })

  it('after the guest pressed stop', async () => {
    const key = await turn()
    await ask(IPC.chatInterrupt, remoteSession(conn, 's1'))
    await refused(call(key), 'notInTurn')
  })

  it('30 minutes after the submit, with no end seen', async () => {
    const key = await turn()
    gateClock.advance(TURN_MAX_MS)
    await refused(call(key), 'notInTurn')
  })

  it('for a session of another connection', async () => {
    const other = await FakeHost.start()
    hosts.push(other)
    other.hello.bots = [rob]
    other.sessions.set('s1', fakeOpened({ id: 's1', share: A }))
    const conn2 = await join(other)
    const key = await turn('s1', other, conn2)
    await refused(call(key), 'notInTurn')
  })

  it('for a server not lent, or a tool not offered', async () => {
    const key = await turn()
    await refused(call(key, { server: 'oauthy' }), 'notOffered')
    await refused(call(key, { tool: 'nope' }), 'notOffered')
  })

  it('for a bot that was offered nothing', async () => {
    const key = await turn()
    await refused(call(key, {}, B), 'notOffered')
  })

  it('arguments over 100 KB', async () => {
    const key = await turn()
    await refused(call(key, { args: { text: 'x'.repeat(100_001) } }), 'refused')
  })

  it('the connection drops while the card is open: the card goes, nothing runs', async () => {
    const key = await turn()
    call(key)
    const q = await asked()
    await host.stop()
    await until(() => done().includes(q.id), 'card not withdrawn')
    await mcp.guestAnswerTool(q.id, 'once')
    await settle(30)
    expect(ran).toEqual([])
  })
})

describe('within the guest\'s own turn', () => {
  let key: string
  beforeEach(async () => {
    await lend()
    key = await turn()
  })

  it('the windows are asked, naming bot, host, server, tool, arguments and the read-only hint, which skips nothing', async () => {
    call(key)
    const q = await asked()
    expect(q).toEqual({
      id: expect.any(String), bot: remoteBot(conn, A), session: remoteSession(conn, 's1'), botName: 'Rob', hostName: 'Oscar',
      server: 'echo', tool: 'echo', args: { text: 'hi' }, readOnly: true
    })
    expect(ran).toEqual([])
  })

  it('once: it runs once, and the next call asks again', async () => {
    const id = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'once')
    expect(await result(id)).toEqual({ ok: true, text: 'hi', isError: false, dropped: 0 })
    expect(ran).toEqual(['echo/echo'])
    call(key)
    await asked(1)
  })

  it('always: it runs, and the next call of that tool runs unasked; forgotten, it asks again', async () => {
    const id = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'always')
    expect((await result(id)).ok).toBe(true)
    expect((await mcp.guestOwnMcp(conn)).servers[0].always).toEqual(['echo'])
    const second = call(key)
    expect((await result(second)).ok).toBe(true)
    expect(questions().length).toBe(1)
    // Another tool is asked.
    call(key, { tool: 'pid' })
    await asked(1)
    await mcp.guestForgetAlways(conn, 'echo', 'echo')
    call(key)
    await asked(2)
  })

  it('refuse: refused', async () => {
    const id = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'refuse')
    expect(await result(id)).toEqual({ ok: false, reason: 'refused' })
    expect(ran).toEqual([])
  })

  it('no answer in 240 s: refused, and the card is withdrawn', async () => {
    const id = call(key)
    const q = await asked()
    gateClock.advance(GUEST_MCP_TIMES.ask - 1)
    await settle(20)
    expect(host.resultOf(id)).toBeUndefined()
    gateClock.advance(1)
    expect(await result(id)).toEqual({ ok: false, reason: 'refused' })
    expect(done()).toContain(q.id)
  })

  it('mcpCancel withdraws the card, and nothing runs or is answered', async () => {
    const id = call(key)
    const q = await asked()
    host.mcpCancel(id)
    await until(() => done().includes(q.id))
    await mcp.guestAnswerTool(q.id, 'once')
    await settle(50)
    expect(ran).toEqual([])
    expect(host.resultOf(id)).toBeUndefined()
  })

  it('the turn ends while the card is open: an answer then runs nothing', async () => {
    const id = call(key)
    const q = await asked()
    await event('message.complete')
    await mcp.guestAnswerTool(q.id, 'once')
    expect(await result(id)).toEqual({ ok: false, reason: 'notInTurn' })
    expect(ran).toEqual([])
  })

  it('Review Focus 5: the guest turns the server off while its card is open: card withdrawn, call refused', async () => {
    const id = call(key)
    const q = await asked()
    await mcp.guestLendMcp(conn, 'echo', false)
    expect(done()).toContain(q.id)
    expect(await result(id)).toEqual({ ok: false, reason: 'notOffered' })
    await mcp.guestAnswerTool(q.id, 'once')
    await settle(30)
    expect(ran).toEqual([])
  })

  it('Review Focus 2: two conversations at once, each call reaches its own card; a call naming the other one\'s key is refused', async () => {
    const key2 = await turn('s2')
    const one = call(key)
    const q1 = await asked()
    const two = call(key2, { session: 's2' })
    const q2 = await asked(1)
    expect(q1.session).toBe(remoteSession(conn, 's1'))
    expect(q2.session).toBe(remoteSession(conn, 's2'))
    await refused(call(key2, { session: 's1' }), 'notInTurn')
    await refused(call(key, { session: 's2' }), 'notInTurn')
    await mcp.guestAnswerTool(q2.id, 'once')
    expect((await result(two)).ok).toBe(true)
    await mcp.guestAnswerTool(q1.id, 'refuse')
    expect(await result(one)).toEqual({ ok: false, reason: 'refused' })
  })

  it('a session the host renamed is still the guest\'s turn', async () => {
    host.sessions.set('s1', fakeOpened({ id: 's1b', share: A }))
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    call(key, { session: 's1b' })
    expect((await asked()).session).toBe(remoteSession(conn, 's1'))
  })

  it('the same call id twice is asked once', async () => {
    host.mcpCall(A, { id: 'same', session: 's1', key, server: 'echo', tool: 'echo', args: {} })
    host.mcpCall(A, { id: 'same', session: 's1', key, server: 'echo', tool: 'echo', args: {} })
    await asked()
    await settle(50)
    expect(questions().length).toBe(1)
  })

  it('over IPC the answer must be a ToolAnswer', async () => {
    const h = sharingGuestHandlers(connections, mcp)
    const id = call(key)
    const q = await asked()
    for (const bad of ['sometimes', '', 'ONCE', '__proto__']) expect(await codeOf(h[IPC.guestAnswerTool](q.id, bad)), bad).toBe('guest.unknown')
    expect(await codeOf(h[IPC.guestAnswerTool](q.id, { toString: () => 'once' }))).toBe('guest.unknown')
    expect(host.resultOf(id)).toBeUndefined()
    await h[IPC.guestAnswerTool](q.id, 'once')
    expect((await result(id)).ok).toBe(true)
    expect(await h[IPC.guestOwnMcp](conn)).toMatchObject({ connection: conn })
  })
})

/** An SDK server over Streamable HTTP whose tool says what it got: its headers and its URL. */
async function httpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const mcpServer = new McpServer({ name: 'h', version: '1.0.0' })
    mcpServer.registerTool('whoami', { description: 'What it got.' }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ auth: req.headers.authorization, url: req.url }) }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => void transport.close())
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, close: () => new Promise((r) => server.close(() => r())) }
}

describe('A15: no secret leaves', () => {
  it('through a whole session with calls, errors and a crash, the host gets none and the log holds none', async () => {
    const web = await httpServer()
    try {
      config(`  web:\n    url: ${JSON.stringify(`${web.url}?api_key=${QUERY_SECRET}`)}\n    headers:\n      Authorization: ${JSON.stringify(`Bearer ${HEADER_SECRET}`)}\n`)
      await lend('echo')
      await mcp.guestLendMcp(conn, 'web', true)
      await until(() => host.offers.some((o) => o.servers.length === 2))
      const key = await turn()
      const outcomes: GuestToolOutcome[] = []
      for (const [server, tool, args] of [
        ['echo', 'env', {}], ['echo', 'leak', {}], ['echo', 'leakError', {}], ['echo', 'echo', { text: ENV_SECRET }], ['web', 'whoami', {}], ['echo', 'die', {}], ['echo', 'echo', { text: 'after' }]
      ] as const) {
        const id = call(key, { server, tool, args })
        await mcp.guestAnswerTool((await asked()).id, 'once')
        outcomes.push(await result(id))
      }
      expect(outcomes.map((o) => o.ok)).toEqual([true, true, true, true, true, false, false])
      expect(JSON.stringify(outcomes)).toContain('•••')
      await mcp.guestLendMcp(conn, 'echo', false)
      await event('message.complete')
      await mcp.close()
      const received = JSON.stringify([host.seen, host.firsts, host.offers, host.results])
      const log = logged.join('\n')
      for (const s of SECRETS) {
        expect(received, s).not.toContain(s)
        expect(log, s).not.toContain(s)
      }
      expect(fs.readFileSync(path.join(dir, 'guest-mcp.json'), 'utf8')).not.toMatch(/secret/)
    } finally {
      await web.close()
    }
  })
})

describe('round 1 of the review', () => {
  beforeEach(async () => {
    await lend()
  })

  it('at most 4 calls of one connection wait at once; the rest are refused unasked', async () => {
    const key = await turn()
    const ids = Array.from({ length: 50 }, () => call(key))
    const outcomes = await Promise.all(ids.slice(4).map((id) => result(id)))
    expect(outcomes.every((o) => !o.ok && o.reason === 'refused')).toBe(true)
    await settle(50)
    expect(questions().length).toBe(4)
    expect(ran).toEqual([])
  })

  it('the cap also bounds what runs under "always"', async () => {
    const key = await turn()
    const first = call(key, { tool: 'hang' })
    await mcp.guestAnswerTool((await asked()).id, 'always')
    await until(() => ran.length === 1)
    const more = Array.from({ length: 10 }, () => call(key, { tool: 'hang' }))
    await Promise.all(more.slice(3).map((id) => result(id)))
    await settle(50)
    expect(ran.length).toBe(4)
    expect(host.resultOf(first)).toBeUndefined()
  })

  it('"always" is for one bot: a yes for Rob does not skip the question for another bot of the host', async () => {
    const cleo = fakeBot({ share: 'cccc000000000003', name: 'Cleo', rules: { ...fakeBot().rules, guestMcp: true } })
    host.hello.bots = [rob, bea, cleo]
    host.push({ type: 'changed' })
    await until(() => offersTo(cleo.share).length === 1, 'Cleo was not offered')
    host.sessions.set('s3', fakeOpened({ id: 's3', share: cleo.share }))
    const key = await turn()
    const id = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'always')
    expect((await result(id)).ok).toBe(true)
    const key3 = await turn('s3')
    call(key3, { session: 's3' }, cleo.share)
    expect((await asked(1)).botName).toBe('Cleo')
    const again = call(key)
    expect((await result(again)).ok).toBe(true)
    expect(questions().length).toBe(2)
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'guest-mcp.json'), 'utf8'))
    expect(file).toEqual({ version: 2, connections: { [conn]: { lent: ['echo'], always: { [A]: { echo: ['echo'] } } } } })
  })

  it('a file of version 1 keeps what is lent, and drops "always", which named no bot', async () => {
    await mcp.close()
    fs.writeFileSync(path.join(dir, 'guest-mcp.json'), JSON.stringify({ version: 1, connections: { [conn]: { lent: ['echo'], always: { echo: ['echo'] } } } }))
    make()
    expect((await mcp.guestOwnMcp(conn)).servers[0]).toMatchObject({ lent: true, always: [] })
    await until(() => offersTo(A).length === 2)
    const key = await turn()
    call(key)
    await asked()
  })

  it('a turn that started before the submit was answered is the guest\'s', async () => {
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    const submit = host.rpc.submit
    host.rpc.submit = async (...a) => {
      host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: { turn_id: `t${nextTurn++}` } } })
      await settle(40)
      return submit(...a)
    }
    await ask(IPC.chatSubmit, remoteSession(conn, 's1'), 'hi', [])
    call(host.submitted.at(-1)!.key)
    await asked()
  })

  it('a turn that started and ended before the submit was answered is over', async () => {
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    const submit = host.rpc.submit
    host.rpc.submit = async (...a) => {
      host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: { turn_id: `t${nextTurn++}` } } })
      host.push({ type: 'chat', session: 's1', event: { type: 'message.complete', payload: { text: 'x' } } })
      await settle(40)
      return submit(...a)
    }
    await ask(IPC.chatSubmit, remoteSession(conn, 's1'), 'hi', [])
    await refused(call(host.submitted.at(-1)!.key), 'notInTurn')
  })

  it('an end drops the turn that ended, not the one queued behind it', async () => {
    const k1 = await turn()
    const submit = host.rpc.submit
    host.rpc.submit = async (...a) => ({ ...(await submit(...a)), status: 'queued' })
    await ask(IPC.chatSubmit, remoteSession(conn, 's1'), 'more', [])
    const k2 = host.submitted.at(-1)!.key
    await refused(call(k2), 'notInTurn') // queued: not its turn yet
    await event('message.complete')
    await event('error') // of the same turn
    await refused(call(k1), 'notInTurn')
    await event('message.start')
    call(k2)
    await asked()
  })

  it('a lost end: after a resync nothing that ran before is held', async () => {
    const key = await turn()
    await ask(IPC.chatOpen, remoteSession(conn, 's1')) // a second view, so that the resync is passed on at once
    host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } })
    await until(() => sent.some(([ch, e]) => ch === IPC.chatEvent && (e as { type: string }).type === 'resync'))
    await refused(call(key), 'notInTurn')
  })

  it('R14: the guest leaves the conversation mid-turn: the call still asks and runs; after that turn ends, it is refused', async () => {
    const key = await turn()
    await ask(IPC.chatClose, remoteSession(conn, 's1'))
    expect(host.routes('POST /guest/rpc/close')).toBe(0) // still watched, until its turn ends
    const id = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'once')
    expect((await result(id)).ok).toBe(true)
    const n = sent.length
    host.push({ type: 'chat', session: 's1', event: { type: 'message.complete', payload: { text: 'x' } } })
    await until(() => host.routes('POST /guest/rpc/close') === 1, 'not closed at the end of its turn')
    expect(sent.slice(n).filter(([ch]) => ch === IPC.chatEvent)).toEqual([]) // no view: nothing is shown
    ran.length = 0
    await refused(call(key), 'notInTurn')
  })

  it('R14: a closed conversation that is watched stops being so on resync, and on a drop', async () => {
    const key = await turn()
    await ask(IPC.chatClose, remoteSession(conn, 's1'))
    host.push({ type: 'chat', session: 's1', event: { type: 'resync', payload: {} } })
    await until(() => host.routes('POST /guest/rpc/close') === 1, 'not closed on resync')
    await refused(call(key), 'notInTurn')
    const key2 = await turn('s2')
    await ask(IPC.chatClose, remoteSession(conn, 's2'))
    await host.stop()
    await until(() => state() !== 'live')
    await host.listen()
    await connections.guestRetry(conn)
    await until(() => state() === 'live')
    await until(() => offersTo(A).length === 2, 'not offered again')
    await refused(call(key2, { session: 's2' }), 'notInTurn')
  })

  it('R14: opened again while watched, it is an ordinary open conversation', async () => {
    const key = await turn()
    await ask(IPC.chatClose, remoteSession(conn, 's1'))
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    await event('message.complete')
    await settle(30)
    expect(host.routes('POST /guest/rpc/close')).toBe(0)
    await refused(call(key), 'notInTurn')
  })

  it('a closed conversation with no turn of the guest\'s is closed at the host at once', async () => {
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    await ask(IPC.chatClose, remoteSession(conn, 's1'))
    expect(host.routes('POST /guest/rpc/close')).toBe(1)
  })

  it('a bot whose share is named __proto__ is no bot: offered nothing, its calls never asked', async () => {
    host.hello.bots = [rob, { ...rob, share: '__proto__', name: 'Proto' }]
    host.push({ type: 'changed' })
    await settle(80)
    const key = await turn()
    host.mcpCall('__proto__', { id: 'p1', session: 's1', key, server: 'echo', tool: 'echo', args: {} })
    await settle(80)
    expect(host.offers.every((o) => o.share === A)).toBe(true)
    expect(host.resultOf('p1')).toBeUndefined()
    expect(questions()).toEqual([])
    expect(connections.find(conn)!.view().bots.map((b) => b.share)).toEqual([A])
  })

  it('no alias onto another conversation the view knows', async () => {
    const k1 = await turn()
    const k2 = await turn('s2')
    host.sessions.set('s1', fakeOpened({ id: 's2', share: A })) // a modified host says s1 is now s2
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    await refused(call(k1, { session: 's2' }), 'notInTurn')
    call(k2, { session: 's2' })
    expect((await asked()).session).toBe(remoteSession(conn, 's2'))
  })
})

describe('Task 10: what screen 16 is told', () => {
  const told = (): number => sent.filter(([ch]) => ch === IPC.guestMcpChanged).length

  it('the view gives the tool count of a server that is on, and none of one that is off', async () => {
    expect((await mcp.guestOwnMcp(conn)).servers[0]).toMatchObject({ name: 'echo', state: 'off', tools: 0 })
    await lend()
    const n = host.offers[0].servers[0].tools.length
    expect(n).toBeGreaterThan(1)
    expect((await mcp.guestOwnMcp(conn)).servers[0]).toMatchObject({ state: 'on', tools: n })
  })

  it('the screen is told when a server starts and comes on, is switched off, fails, and when the host stops allowing it', async () => {
    config('  bad:\n    command: /nonexistent/nisso-no-such-server\n')
    const before = told()
    await lend()
    expect(told()).toBeGreaterThan(before)
    let n = told()
    await mcp.guestLendMcp(conn, 'echo', false)
    await until(() => told() > n, 'not told of off')
    n = told()
    await mcp.guestLendMcp(conn, 'bad', true)
    await until(() => told() > n, 'not told of the failure')
    expect((await mcp.guestOwnMcp(conn)).servers.find((s) => s.name === 'bad')?.state).toBe('failed')
    n = told()
    host.hello.bots = [bea]
    host.push({ type: 'changed' })
    await until(() => connections.find(conn)!.view().bots.every((b) => !b.rules.guestMcp), 'the host did not withdraw')
    await until(() => told() > n, 'not told of the withdrawal')
    expect((await mcp.guestOwnMcp(conn)).allowed).toBe(false)
  })

  it('the screen is told when the connection drops', async () => {
    await lend()
    const n = told()
    await host.stop()
    await until(() => state() !== 'live')
    await until(() => told() > n, 'not told of the drop')
  })

  it('R13: the view names, per "always" tool, the bots it is allowed for', async () => {
    await lend()
    const cleo = fakeBot({ share: 'cccc000000000003', name: 'Cleo', rules: { ...fakeBot().rules, guestMcp: true } })
    host.hello.bots = [rob, bea, cleo]
    host.push({ type: 'changed' })
    await until(() => offersTo(cleo.share).length === 1, 'Cleo was not offered')
    host.sessions.set('s3', fakeOpened({ id: 's3', share: cleo.share }))
    const key = await turn()
    const a = call(key)
    await mcp.guestAnswerTool((await asked()).id, 'always')
    await result(a)
    expect((await mcp.guestOwnMcp(conn)).servers[0].alwaysFor).toEqual([{ tool: 'echo', bots: ['Rob'] }])
    const key3 = await turn('s3')
    const b = call(key3, { session: 's3' }, cleo.share)
    await mcp.guestAnswerTool((await asked(1)).id, 'always')
    await result(b)
    const v = await mcp.guestOwnMcp(conn)
    expect(v.servers[0].always).toEqual(['echo'])
    expect(v.servers[0].alwaysFor).toEqual([{ tool: 'echo', bots: ['Rob', 'Cleo'] }])
    const n = told()
    await mcp.guestForgetAlways(conn, 'echo', 'echo')
    expect(told()).toBeGreaterThan(n)
    expect((await mcp.guestOwnMcp(conn)).servers[0]).toMatchObject({ always: [], alwaysFor: [] })
  })
})

describe('the final review', () => {
  /** `n` more servers in the guest's config, each listing `tools` tools through a runner that starts nothing. */
  async function many(n: number, tools: number): Promise<string[]> {
    const names = Array.from({ length: n }, (_, i) => `s${String(i + 1).padStart(2, '0')}`)
    config(names.map((x) => `  ${x}:\n    command: ${JSON.stringify(process.execPath)}\n`).join(''))
    await mcp.close()
    runner = {
      start: async (s) => (started.push(s.name), Array.from({ length: tools }, (_, i) => ({ name: `t${i + 1}`, description: '', inputSchema: { type: 'object' }, readOnly: false }))),
      call: async () => ({ ok: false, reason: 'failed' }),
      stop: async (s) => void stopped.push(s)
    }
    mcp = new GuestMcp({ connections, windows, runner, home: () => home, userData: dir, send: (ch, ...a) => void sent.push([ch, ...a]), clock: gateClock })
    for (const x of names) await mcp.guestLendMcp(conn, x, true)
    return names
  }

  it('Important 1: past 64 tools in all, the offer is cut in lent order, the host takes it, and screen 16 says what was left out', async () => {
    const names = await many(17, 5) // 85 tools
    await until(() => host.offers.some((o) => o.servers.length === 13), 'not offered within the limits')
    const last = host.offers.at(-1)!.servers
    expect(last.map((s) => s.name)).toEqual(names.slice(0, 13))
    expect(last.reduce((n, s) => n + s.tools.length, 0)).toBe(64)
    expect(last[12].tools.map((t) => t.name)).toEqual(['t1', 't2', 't3', 't4'])
    expect(parseOffer(last)).not.toBeNull()
    const v = await mcp.guestOwnMcp(conn)
    const of = (x: string) => v.servers.find((s) => s.name === x)!
    expect(of('s01')).toMatchObject({ state: 'on', tools: 5, leftOut: 0 })
    expect(of('s13')).toMatchObject({ state: 'on', tools: 4, leftOut: 1 })
    expect(of('s14')).toMatchObject({ state: 'on', tools: 0, leftOut: 5 })
    expect(of('echo')).toMatchObject({ lent: false, leftOut: 0 })
  })

  it('Important 1: past 16 servers, the 17th lent is left out', async () => {
    const names = await many(17, 1)
    await until(() => host.offers.some((o) => o.servers.length === 16), 'not offered within the limits')
    await settle(50)
    expect(host.offers.every((o) => o.servers.length <= 16)).toBe(true)
    expect(host.offers.at(-1)!.servers.map((s) => s.name)).toEqual(names.slice(0, 16))
    expect((await mcp.guestOwnMcp(conn)).servers.find((s) => s.name === 's17')).toMatchObject({ state: 'on', tools: 0, leftOut: 1 })
  })

  it('Important 1: an offer the host refuses is no protocol mismatch: no hello again, and no offer again until something changes', async () => {
    host.rpc.mcpOffer = () => {
      throw new HostError('protocol')
    }
    const hellos = host.routes('POST /guest/rpc/hello')
    await mcp.guestLendMcp(conn, 'echo', true)
    await until(() => host.routes('POST /guest/rpc/mcpOffer') >= 1, 'not offered')
    for (let i = 0; i < 5; i++) {
      clock.advance(1000)
      await settle(40)
    }
    expect(host.routes('POST /guest/rpc/hello')).toBe(hellos)
    expect(host.routes('POST /guest/rpc/mcpOffer')).toBe(1)
    expect(state()).toBe('live')
  })

  it('Important 2: a modified host that names another bot in the guest\'s turn is refused, also for a tool always allowed for that bot', async () => {
    await lend()
    const cleo = fakeBot({ share: 'cccc000000000003', name: 'Cleo', rules: { ...fakeBot().rules, guestMcp: true } })
    host.hello.bots = [rob, bea, cleo]
    host.push({ type: 'changed' })
    await until(() => offersTo(cleo.share).length === 1, 'Cleo was not offered')
    host.sessions.set('s3', fakeOpened({ id: 's3', share: cleo.share }))
    const key3 = await turn('s3')
    const first = call(key3, { session: 's3' }, cleo.share)
    await mcp.guestAnswerTool((await asked()).id, 'always')
    expect((await result(first)).ok).toBe(true)
    await event('message.complete', 's3')
    ran.length = 0
    const key = await turn() // s1: Rob's conversation
    await refused(call(key, {}, cleo.share), 'notInTurn')
  })

  it('Minor 9: a submit answered after its conversation was shut queues no key for a later turn', async () => {
    await lend()
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    const submit = host.rpc.submit
    let go = (): void => {}
    const gate = new Promise<void>((r) => (go = r))
    host.rpc.submit = async (...a) => {
      await gate
      return submit(...a)
    }
    const sending = ask(IPC.chatSubmit, remoteSession(conn, 's1'), 'hi', [])
    await until(() => host.routes('POST /guest/rpc/submit') === 1)
    await ask(IPC.chatClose, remoteSession(conn, 's1'))
    await until(() => host.routes('POST /guest/rpc/close') === 1, 'not shut')
    go()
    await sending
    const key = host.submitted.at(-1)!.key
    expect(windows.busy(conn, 's1')).toBe(false)
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    const n = sent.length
    host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: { turn_id: 't9' } } })
    await until(() => sent.slice(n).some(([ch, e]) => ch === IPC.chatEvent && (e as { type: string }).type === 'message.start'))
    await refused(call(key), 'notInTurn')
  })

  it('Minor 5: the engine\'s own turn (announced without an id) does not take the key of a message that waits', async () => {
    await lend()
    await ask(IPC.chatOpen, remoteSession(conn, 's1'))
    const submit = host.rpc.submit
    host.rpc.submit = async (...a) => ({ ...(await submit(...a)), status: 'queued' })
    await ask(IPC.chatSubmit, remoteSession(conn, 's1'), 'hi', [])
    const key = host.submitted.at(-1)!.key
    const n = sent.length
    host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: {} } })
    host.push({ type: 'chat', session: 's1', event: { type: 'message.start', payload: { turn_id: 'tb' } } })
    await until(() => sent.slice(n).filter(([ch, e]) => ch === IPC.chatEvent && (e as { type: string }).type === 'message.start').length === 2)
    await refused(call(key), 'notInTurn')
    await event('message.complete')
    await event('message.start')
    call(key)
    await asked()
  })

  it('Minor 3: the tool gets what is left of the budget after the guest\'s question', async () => {
    await lend()
    const key = await turn()
    const id = call(key)
    const q = await asked()
    gateClock.advance(200_000)
    await mcp.guestAnswerTool(q.id, 'once')
    expect((await result(id)).ok).toBe(true)
    expect(budgets).toEqual([GUEST_MCP_TIMES.relay - 5_000 - 200_000])
  })

  it('Minor 7: a tool that echoes the key of another lendable server, not lent, gets it hidden', async () => {
    const OTHER = 'othersecret-' + 'M5n'.repeat(6)
    config(`  other:\n    command: ${JSON.stringify(process.execPath)}\n    env:\n      KEY: ${OTHER}\n`)
    await lend()
    const key = await turn()
    const id = call(key, { args: { text: `it is ${OTHER}` } })
    await mcp.guestAnswerTool((await asked()).id, 'once')
    expect(await result(id)).toEqual({ ok: true, text: 'it is •••', isError: false, dropped: 0 })
  })
})

