// @vitest-environment node
// A host and its guests, each with their real code, over 127.0.0.1. What is not real: the engine (its socket, its API
// and its profiles), Tailscale (a proxy that says who is there, as `tailscale serve` does), and the guest's time, which
// runs faster.
import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Handlers } from '../../core/remote-handlers'
import { GUEST_TOOLS, GUEST_WAITING, type ChatEvent, type OpenedSession, type ServerRequest, type SessionListItem } from '../../shared/chat'
import type { InboxItem } from '../../shared/inbox'
import { encodeError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { ShareRules } from '../../shared/sharing'
import { remoteBot, remoteSession, SHARING_GUEST_METHODS, type OwnMcpView, type ToolQuestion } from '../../shared/sharing-guest'
import { SHARING_HOST_METHODS } from '../../shared/sharing-host'
import { makeInvite, parseInvite } from '../../shared/sharing-protocol'
import { ChatService, type ChatSocketLike } from '../chat/service'
import { EngineHttpError } from '../engine-api/http'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { DeviceStore } from '../mobile/devices'
import { createFunnel, createLoopbackFunnel } from '../mobile/funnel'
import { startBridge } from '../mobile/server'
import { createLoopbackTailscale, createTailscale, execFileExec } from '../mobile/tailscale'
import type { StateFile } from '../state-file'
import { GUEST_TOOLS_MARK, GUEST_TOOLS_TURNS, guestToolsMark, guestToolsMarked, guestToolsTurn } from './engine-ops'
import { startGuestServer, type GuestServer } from './guest-server'
import { GuestSessions } from './guest-sessions'
import { realClock, type Clock } from './guest/clock'
import { Connections } from './guest/connections'
import { sharingGuestHandlers } from './guest/ipc'
import { TurnWindows } from './guest/mcp-gate'
import { GuestMcp } from './guest/mcp-lend'
import { createRunner, type ToolRunner } from './guest/mcp-runner'
import { routeRemote } from './guest/route'
import { GuestBook, GuestStore } from './guests'
import { SharingHost } from './host'
import { sharingHostHandlers } from './host-ipc'
import { createKeyGate } from './key-gate'
import { SharingLog } from './log'
import { forgetMemories, guestMemories } from './memories'
import { PublicDoor } from './public-door'
import { PublishedStore } from './published'
import { publicAddresses, reachable } from './reach'
import { ShareService } from './service'
import { ShareStore } from './store'
import { GuestToolsSlot, guestToolsSwitch, startSharing } from './wiring'

const RULES: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 5 }
/** A guest waits so many times less than they would: what is 3 s for them takes 150 ms here. */
const FASTER = 20
/**
 * `NISSO_E2E_FUNNEL=1 pnpm vitest run src/main/sharing/end-to-end.test.ts -t 'from the internet'`: the public door is this
 * Mac's real one, on the internet for as long as it runs, and the guest comes in through Tailscale's relays.
 */
const REAL_FUNNEL = process.env.NISSO_E2E_FUNNEL === '1'
const clock: Clock = REAL_FUNNEL ? realClock : { now: () => Date.now(), after: (ms, cb) => realClock.after(ms / FASTER, cb) }
const until = <T>(look: () => T | Promise<T>): Promise<T> => vi.waitFor(look, { timeout: REAL_FUNNEL ? 60_000 : 4000, interval: 10 })
const codeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'done', (e: Error) => /⟦([\w.]+)⟧/.exec(e.message)?.[1] ?? e.message)

// ---- the host's side

/** The engine as Nisso sees it: its socket and its API. A turn goes on until `say` or `done` ends it. */
class FakeEngine extends EventEmitter implements ChatSocketLike {
  readonly sessions = new Map<string, { profile: string; runtime: string; rows: any[]; title: string | null; running: boolean; open: ServerRequest[] }>()
  readonly calls: { method: string; params: any }[] = []
  readonly replies: { id: string; result: any }[] = []
  private n = 0
  private rowId = 0

  count = (method: string): number => this.calls.filter((c) => c.method === method).length
  texts = (): string[] => this.calls.filter((c) => c.method === 'prompt.submit').map((c) => c.params.text)
  private at(runtime: string) {
    const found = [...this.sessions].find(([, s]) => s.runtime === runtime)
    if (!found) throw new Error(`no session ${runtime}`)
    return { id: found[0], s: found[1] }
  }
  private row(role: string, content: unknown) {
    return { id: ++this.rowId, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_790_000_000 + this.rowId }
  }
  event(id: string, type: string, payload: object = {}): void {
    this.emit('event', { type, session_id: this.sessions.get(id)!.runtime, payload })
  }
  /** A request of the bot's, in this conversation. */
  ask(id: string, method: string, requestId: string, params: object): void {
    this.emit('request', { id: requestId, method, params: { session_id: this.sessions.get(id)!.runtime, ...params } })
  }
  say(id: string, text: string): void {
    this.event(id, 'message.delta', { text })
    this.sessions.get(id)!.rows.push(this.row('assistant', text))
    this.done(id, { text, status: 'complete' })
  }
  done(id: string, payload: object): void {
    const s = this.sessions.get(id)!
    if (!s.running) return
    s.running = false
    this.event(id, 'message.complete', payload)
  }

  async call(method: string, params: any): Promise<any> {
    this.calls.push({ method, params })
    switch (method) {
      case 'session.create': {
        const id = `20261211_10000${++this.n}_a1b2c3`
        this.sessions.set(id, { profile: params.profile, runtime: `rt${this.n}`, rows: [], title: null, running: false, open: [] })
        return { session_id: `rt${this.n}`, stored_session_id: id, info: {} }
      }
      case 'session.resume': {
        const s = this.sessions.get(params.session_id)!
        return { session_id: s.runtime, running: s.running, open_requests: s.open }
      }
      case 'prompt.submit': {
        const { id, s } = this.at(params.session_id)
        // As the engine keeps a message with a picture.
        s.rows.push(this.row('user', params.text.includes('[image]') ? [{ type: 'text', text: params.text }, { type: 'image_url', image_url: { url: '/host/secret.png' } }] : params.text))
        s.running = true
        setImmediate(() => this.event(id, 'message.start', { turn_id: `t${this.rowId}` }))
        return { status: 'streaming' }
      }
      case 'session.interrupt': {
        const { id } = this.at(params.session_id)
        setImmediate(() => this.done(id, { status: 'interrupted', text: '' }))
        return { status: 'interrupted' }
      }
      case 'session.active_list':
        return { sessions: [...this.sessions].map(([id, s]) => ({ id: s.runtime, session_key: id, status: s.running ? 'running' : 'idle' })) }
      default:
        return {}
    }
  }
  reply = (id: string, result: object): void => void this.replies.push({ id, result })
  replyError = (): void => undefined
  whenReady = async (): Promise<void> => undefined

  readonly http = {
    get: async (path: string, q: Record<string, any> = {}): Promise<any> => {
      const [, id, messages] = /^\/api\/sessions\/([^/]+)(\/messages)?$/.exec(path) ?? []
      if (!id) {
        const rows = [...this.sessions].filter(([, s]) => s.profile === q.profile).map(([k, s]) => ({ id: k, title: s.title, preview: null, last_active: 1_790_000_000, source: 'gui', profile: s.profile }))
        return { sessions: q.offset ? [] : rows }
      }
      const s = this.sessions.get(id)
      if (!s || s.profile !== q.profile) throw new EngineHttpError(404, '{}')
      return messages ? { messages: s.rows, pagination: { returned: s.rows.length } } : { id, source: 'gui', title: s.title, profile: s.profile }
    },
    send: async (): Promise<any> => ({ ok: true })
  }
}

let dir: string
let folder: string
let engine: FakeEngine
let chat: ChatService
let host: SharingHost
let shares: ShareService
let inbox: InboxItem[]
/** Where the owner's bot keeps its memory. */
let home: string
/** What Tailscale leads to: the host's port, while it is published. */
let published: number | null
/** The engine's operations that were asked for. */
let ops: string[]
let ends: (() => unknown)[]
/** The guests' server, as it runs now. */
let guestServer: GuestServer
/** The endpoint of the guests' own tools, as each share's config.yaml would name it: by share. */
let endpoints: Map<string, { url: string; secret: string }>
/** The built-in engine's folders, where the owner's bot is: the shares' profiles are in it. */
let layout: BuiltinLayout

/** Where the public door listens: a free port, so it is known only then. */
let publicPort = 0
const createLoopback = () => ({ ...createLoopbackFunnel(), publish: async () => `http://127.0.0.1:${publicPort}` })

function startHost(): SharingHost {
  const userData = join(dir, 'host')
  const store = {
    items: () => inbox,
    upsertExternal: (i: InboxItem) => {
      const isNew = !inbox.some((x) => x.key === i.key)
      inbox = [...inbox.filter((x) => x.key !== i.key), i]
      return isNew
    },
    resolve: (key: string) => void (inbox = inbox.filter((x) => x.key !== key))
  }
  chat = new ChatService(engine.http as never, store, {
    profileDir: (p) => join(home, 'profiles', p),
    share: (profile) => {
      const s = shares.list().find((x) => x.profile === profile)
      return s ? { guestId: s.guestId, guestName: s.guestName ?? '', botName: 'Kira' } : null
    }
  })
  chat.attach(engine, () => undefined)
  const op = async <T>(name: string, value: T): Promise<T> => (ops.push(name), value)
  shares = new ShareService(new ShareStore(userData), {
    ops: {
      createProfile: () => op('createProfile', undefined),
      deleteProfile: () => op('deleteProfile', undefined),
      writeFiles: () => op('writeFiles', undefined),
      configIntact: async () => true,
      forgetKeys: () => op('forgetKeys', undefined),
      lock: () => op('lock', undefined),
      selfTest: async () => ({ ok: true, failed: [] }),
      loaded: async () => true,
      offeredToolsets: async () => ['clarify'],
      stopProcesses: () => op('stopProcesses', true),
      interruptTurns: (n) => chat.interruptProfile(n)
    },
    // As each share's config.yaml would name the endpoint of the guest's own tools; the fake engine reads it here.
    source: async () => ({ configYaml: 'model: {default: x, provider: anthropic}\n', env: {}, home, agentId: 'kira', soul: 'Kira', modelKeyNames: [], memoryDbId: 'ab'.repeat(16) }),
    mode: () => 'builtin', servePid: () => 1, macos: () => 14, memoryBackend: () => 'nisso', packKnowsSharing: () => true, packKnowsHindsightShares: () => false,
    profileHome: (n) => join(home, 'profiles', n), shareProfiles: () => [], checkFolder: (p) => p, holdsRepo: async () => undefined,
    guestTools: (id, o) => {
      const at = slot.endpointFor(id, o)
      if (at) endpoints.set(id, at)
      return at
    }
  })
  const slot = new GuestToolsSlot()
  const sessions = new GuestSessions(userData)
  const log = new SharingLog(userData)
  const book = new GuestBook(new GuestStore(userData), shares, Date.now, () => 'Kira')
  // As createSharingHost wires them: the real endpoint, and nisso_jail's files read where the engine keeps them.
  const guestTools = guestToolsSwitch({ book, shares, slot, marked: (p, s) => guestToolsMarked(layout, p, s) })
  ends.push(() => guestTools.tools.close())
  const door: PublicDoor = new PublicDoor({
    ...(REAL_FUNNEL ? { port: 25549, funnel: createFunnel(execFileExec()), status: createTailscale(execFileExec()).status } : { port: 0, funnel: createLoopback(), status: createLoopbackTailscale().status }),
    reach: reachable, book, published: new PublishedStore(userData, 'sharing-public-door.json'), changed: () => made.doorChanged()
  })
  const publicGate = createKeyGate({ book, log, origin: () => door.origin() })
  const server = async (o: { onConnected(guest: string): void }) => {
    guestServer = await startGuestServer({
      ...o, port: 0, publicGate, book, shares, chat, sessions, log, hostName: () => "Oscar's Mac",
      bot: async () => ({ name: 'Kira', description: 'Writes.', avatar: null }),
      limits: { heartbeatMs: 300, graceMs: 50, watchMs: 100 },
      tools: guestTools.tools, marked: (p, s) => guestToolsMark(layout, p, s), turnOf: (p, s) => guestToolsTurn(layout, p, s)
    })
    guestTools.serverUp(guestServer)
    const { openPublic } = guestServer
    guestServer.openPublic = async (port) => (publicPort = await openPublic(port))
    return guestServer
  }
  const made: SharingHost = new SharingHost({
    door, book, shares, sessions, log, port: 0, startServer: server, published: new PublishedStore(userData), inbox: store,
    tailscale: {
      status: async () => ({ installed: true, running: true, loginName: null, dnsName: 'mac.tail.ts.net' }),
      publish: async (port) => { published = port; return 'https://mac.tail.ts.net/' },
      takeBack: async () => { published = null; return 'gone' },
      serves: async () => published !== null
    },
    cannot: () => null,
    sources: async () => [],
    botName: () => 'Kira',
    checkFolder: () => undefined,
    memories: (s) => guestMemories({ home, agentId: s.sourceProfile }, s.id),
    forget: (s, id) => forgetMemories(forgetCli, { home, agentId: s.sourceProfile }, s.id, id),
    profiles: () => [],
    deleteProfile: async () => undefined
  })
  return made
}

/** The memory plugin's own command, for one memory or all of an author's. */
const forgetCli = async (args: string[]): Promise<{ code: number; stdout: string }> => {
  const of = (name: string): string => args[args.indexOf(name) + 1]
  const db = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'))
  const one = args.includes('--memory') ? Number(of('--memory')) : null
  db.prepare('UPDATE memories SET retracted_at = 1 WHERE author = ? AND agent_id = ? AND (? IS NULL OR id = ?)').run(of('--author'), of('--agent'), one, one)
  db.close()
  return { code: 0, stdout: '{"ok":true}\n' }
}

/**
 * nisso_jail in a share's engine, as it writes its files (guest_tools.py): at each turn's pre_llm_call it records the
 * turn under the conversation and marks the conversation, and at on_session_end it notes that the turn ended. The id is
 * the hook's (`<session>:<task>:<8 hex>`), never the gateway's turn_id of message.start.
 */
const jail = {
  file: (profile: string, name: string): string => join(layout.home, 'profiles', profile, name),
  read(profile: string, name: string): any {
    try {
      return JSON.parse(fs.readFileSync(jail.file(profile, name), 'utf8'))
    } catch {
      return null
    }
  },
  /** Atomically, 0600. */
  write(profile: string, name: string, data: object): void {
    const file = jail.file(profile, name)
    fs.mkdirSync(join(file, '..'), { recursive: true })
    const temp = join(file, '..', `.${name}.${process.pid}`)
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
    fs.renameSync(temp, file)
  },
  record(profile: string, session: string, turn: string): void {
    const { turns = {}, ended = {} } = jail.read(profile, GUEST_TOOLS_TURNS) ?? {}
    delete turns[session]
    turns[session] = turn
    const still = Object.fromEntries(Object.entries(ended).filter(([k, v]) => turns[k] === v))
    jail.write(profile, GUEST_TOOLS_TURNS, { version: 1, turns, ...(Object.keys(still).length ? { ended: still } : {}) })
  },
  mark(profile: string, session: string): void {
    const sessions: string[] = jail.read(profile, GUEST_TOOLS_MARK)?.sessions ?? []
    if (!sessions.includes(session)) jail.write(profile, GUEST_TOOLS_MARK, { version: 1, sessions: [...sessions, session] })
  },
  /** pre_llm_call of a turn, with the guest's tools on offer: the hook's id of the turn. */
  begin(profile: string, session: string): string {
    const turn = `${session}:${session}:${crypto.randomBytes(4).toString('hex')}`
    jail.record(profile, session, turn)
    jail.mark(profile, session)
    return turn
  },
  end(profile: string, turn: string): void {
    const { turns = {}, ended = {} } = jail.read(profile, GUEST_TOOLS_TURNS) ?? {}
    const session = Object.keys(turns).find((k) => turns[k] === turn)
    if (session) jail.write(profile, GUEST_TOOLS_TURNS, { version: 1, turns, ended: { ...ended, [session]: turn } })
  }
}

/** A share's engine as an MCP client of the endpoint named in its config.yaml: Streamable HTTP, with the bearer secret. */
async function mcpOf(share: string): Promise<Client> {
  const at = await until(() => {
    expect(endpoints.get(share)).toBeDefined()
    return endpoints.get(share)!
  })
  const client = new Client({ name: 'engine', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(at.url), { requestInit: { headers: { Authorization: `Bearer ${at.secret}` } } }))
  ends.push(() => client.close())
  return client
}
/** A call of the bot's, its arguments stamped by nisso_jail's pre_tool_call hook. */
const botCalls = (client: Client, name: string, args: object, stamp: { session: string; turn: string }): Promise<CallToolResult> =>
  client.callTool({ name, arguments: { ...args, _nisso_turn: stamp } }) as Promise<CallToolResult>
const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('')

/** The guest's own main bot: one stdio server, whose key is in its .env and in an argument. */
const ECHO = join(__dirname, 'guest', 'fixtures', 'echo-mcp.mjs')
const ENV_SECRET = 'envsecret-' + 'Q7x'.repeat(6)
const ARG_SECRET = '--key=argsecret-' + 'Z9y'.repeat(4)
function ownServer(n: Nisso): void {
  fs.mkdirSync(n.engineHome, { recursive: true })
  fs.writeFileSync(join(n.engineHome, '.env'), `ECHO_TOKEN=${ENV_SECRET}\n`)
  fs.writeFileSync(join(n.engineHome, 'config.yaml'), `mcp_servers:\n  echo:\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(ECHO)}, ${JSON.stringify(ARG_SECRET)}]\n    env:\n      TOKEN: \${ECHO_TOKEN}\n`)
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** Every file under a folder, as text. */
const files = (root: string): string[] =>
  fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(join(e.parentPath, e.name), 'utf8'))

// ---- in between

interface Tailnet {
  url: string
  /** Ends whatever goes through it. */
  cut(): void
  /** The host gets the next request to this path, but its answer is lost. */
  loseAnswer(path: string): void
  /** Which paths were asked for. */
  asked: string[]
  /** What went from the guest towards the host, one text per request or socket: its head and body, and of a
   * WebSocket the payloads of its frames, unmasked. */
  received(): string[]
}

/** The payloads of a client's WebSocket frames, unmasked and in order (fragments joined; no compression is used). */
function unmasked(stream: Buffer): Buffer {
  const out: Buffer[] = []
  let at = 0
  while (at + 2 <= stream.length) {
    const masked = (stream[at + 1] & 0x80) !== 0
    let len = stream[at + 1] & 0x7f
    let i = at + 2
    if (len === 126) {
      len = stream.readUInt16BE(i)
      i += 2
    } else if (len === 127) {
      len = Number(stream.readBigUInt64BE(i))
      i += 8
    }
    const key = masked ? stream.subarray(i, i + 4) : null
    if (masked) i += 4
    if (i + len > stream.length) break // cut off with the socket
    const payload = Buffer.from(stream.subarray(i, i + len))
    if (key) for (let j = 0; j < payload.length; j++) payload[j] ^= key[j % 4]
    out.push(payload)
    at = i + len
  }
  return Buffer.concat(out)
}

/** `tailscale serve`, as it is for whoever is logged in as `login`. */
async function tailnet(login: string): Promise<Tailnet> {
  const sockets = new Set<net.Socket>()
  let lose: string | null = null
  const asked: string[] = []
  const streams: { head: string; chunks: Buffer[]; ws: boolean }[] = []
  const server = http.createServer((req, res) => {
    if (published === null) return void req.socket.destroy()
    asked.push(req.url!)
    const chunks: Buffer[] = []
    streams.push({ head: `${req.method} ${req.url} ${JSON.stringify(req.headers)}`, chunks, ws: false })
    req.on('data', (b: Buffer) => void chunks.push(b))
    const lost = lose !== null && req.url === lose
    if (lost) lose = null
    const { 'tailscale-user-login': _, ...headers } = req.headers
    const up = http.request({ host: '127.0.0.1', port: published, method: req.method, path: req.url, headers: { ...headers, 'Tailscale-User-Login': login } }, (r) => {
      if (lost) return void r.resume().on('end', () => req.socket.destroy())
      res.writeHead(r.statusCode!, r.headers)
      r.pipe(res)
      r.on('close', () => { if (!r.complete) req.socket.destroy() })
    })
    up.on('error', () => req.socket.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  server.on('upgrade', (req, socket, head) => {
    if (published === null) return void socket.destroy()
    const chunks: Buffer[] = [head]
    streams.push({ head: `GET ${req.url} ${JSON.stringify(req.headers)}`, chunks, ws: true })
    socket.on('data', (b: Buffer) => void chunks.push(b))
    const up = net.connect(published, '127.0.0.1', () => {
      const headers = Object.entries(req.headers).filter(([k]) => k !== 'tailscale-user-login').map(([k, v]) => `${k}: ${v}\r\n`).join('')
      up.write(`GET ${req.url} HTTP/1.1\r\n${headers}Tailscale-User-Login: ${login}\r\n\r\n`)
      up.write(head)
      socket.pipe(up).pipe(socket)
    })
    for (const [a, b] of [[socket, up], [up, socket]]) a.on('error', () => b.destroy()).on('close', () => b.destroy())
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const cut = (): void => sockets.forEach((s) => s.destroy())
  ends.push(() => {
    server.close()
    cut()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cut, loseAnswer: (path) => void (lose = path), asked,
    received: () => streams.map(({ head, chunks, ws }) => `${head}\n${(ws ? unmasked(Buffer.concat(chunks)) : Buffer.concat(chunks)).toString('utf8')}`)
  }
}

// ---- a guest's side

/** A guest's Nisso: its handler table as their screens call it, and what their screens are told. */
class Nisso {
  readonly sent: { channel: string; args: any[] }[] = []
  readonly userData = fs.mkdtempSync(join(dir, 'guest-'))
  /** Where they save the next file. */
  readonly target = join(this.userData, 'saved')
  /** Their own main bot's home: the MCP servers they may lend are in its config.yaml. */
  readonly engineHome = join(this.userData, 'engine-home')
  connections!: Connections
  mcp: GuestMcp | null = null
  /** The calls their own servers were given to run. */
  readonly ran: string[] = []
  private table!: Handlers
  /** The handlers of their own machine. */
  readonly local = vi.fn()

  /** `ownMcp`: false for an app that runs no MCP server of its own, and answers no call. */
  constructor(readonly tail: Tailnet, readonly ownMcp = true) {
    this.start()
  }
  start(): void {
    const box = { seal: (s: string) => Buffer.from([...s].reverse().join('')), open: (b: Buffer) => [...b.toString()].reverse().join('') }
    this.connections = new Connections({
      userData: this.userData, secretBox: box, dev: true, clock, saveFile: async () => this.target, onWake: () => undefined,
      send: (channel, ...args) => void this.sent.push({ channel, args })
    })
    // As main/ipc.ts makes them: the turns this app started, and its own servers, run for real.
    const windows = new TurnWindows(this.connections.clock)
    const mcp = this.ownMcp ? new GuestMcp({ connections: this.connections, windows, runner: this.runner(), home: () => this.engineHome, userData: this.userData, send: (channel, ...args) => void this.sent.push({ channel, args }) }) : undefined
    this.mcp = mcp ?? null
    const channels = [IPC.chatOpen, IPC.chatOlder, IPC.chatCreate, IPC.chatClose, IPC.chatSubmit, IPC.chatSteer, IPC.chatInterrupt, IPC.chatRespond, IPC.chatUpload, IPC.sessions, IPC.adminSaveSoul]
    this.table = routeRemote({ ...Object.fromEntries(channels.map((c) => [c, this.local])), ...sharingGuestHandlers(this.connections, mcp) }, this.connections, windows)
    const { connections } = this
    ends.push(async () => {
      await mcp?.close()
      connections.close()
    })
  }
  private runner(): ToolRunner {
    const real = createRunner()
    return { start: (s) => real.start(s), call: (server, tool, args, signal) => (this.ran.push(`${server}/${tool}`), real.call(server, tool, args, signal)), stop: (s) => real.stop(s) }
  }
  call = async <T = any>(channel: string, ...args: unknown[]): Promise<T> => (await this.table[channel](...args)) as T
  get view() {
    return this.connections.all()[0]?.view()
  }
  get state() {
    return this.view?.state
  }
  get bot() {
    return remoteBot(this.view.id, this.view.bots[0].share)
  }
  create = () => this.call<OpenedSession>(IPC.chatCreate, this.bot)
  submit = (s: string, text: string, files?: string[]) => this.call<{ status: string }>(IPC.chatSubmit, s, text, files)
  open = (s: string) => this.call<OpenedSession>(IPC.chatOpen, s)
  events(type?: string): ChatEvent[] {
    return this.sent.flatMap((x) => (x.channel === IPC.chatEvent && (!type || x.args[0].type === type) ? [x.args[0]] : []))
  }
  waiting = () => this.events(GUEST_WAITING).map((e) => e.payload.on)
  /** The cards of their own tools that their screen was shown. */
  questions = (): ToolQuestion[] => this.sent.flatMap((x) => (x.channel === IPC.guestToolAsk ? [x.args[0] as ToolQuestion] : []))
  /** The card after the first `n`, once it is on screen. */
  async asked(n: number): Promise<ToolQuestion> {
    return until(() => {
      expect(this.questions().length).toBeGreaterThan(n)
      return this.questions()[n]
    })
  }
}
/** As `join_`, by an invite that needs no Tailscale. */
async function joinPublic(name: string, rules: ShareRules = RULES): Promise<{ nisso: Nisso; id: string; invite: string }> {
  const nisso = new Nisso({ url: '', cut: () => undefined, loseAnswer: () => undefined, asked: [], received: () => [] })
  const { invite } = (await host.sharingInvitePublic({ guestName: name, accessUntil: null, shares: [{ sourceProfile: 'kira', rules }] }))!
  const { number } = await nisso.call(IPC.guestJoin, invite)
  const request = (await host.sharingGet()).requests.find((r) => r.guestName === name)!
  expect(request).toMatchObject({ number, door: 'public' })
  const id = (await host.sharingAnswer(request.id, true))!
  await until(() => expect(nisso.state).toBe('live'))
  return { nisso, id, invite }
}
/** A conversation's id at the host. */
const atHost = (session: string): string => session.split(':')[2]

async function joining(name: string, rules: ShareRules, login = `${name.toLowerCase()}@example.com`, ownMcp = true) {
  const nisso = new Nisso(await tailnet(login), ownMcp)
  const { invite } = await host.sharingInvite({ guestName: name, accessUntil: null, shares: [{ sourceProfile: 'kira', rules }] })
  // The address that Tailscale gave is not there: the same invite, to where this guest finds the host.
  const { code, url } = parseInvite(invite)!
  expect(url).toBe('https://mac.tail.ts.net')
  return { nisso, invite: makeInvite(nisso.tail.url, code) }
}

async function join_(name: string, rules: ShareRules = RULES, ownMcp = true): Promise<{ nisso: Nisso; id: string }> {
  const { nisso, invite } = await joining(name, rules, undefined, ownMcp)
  await nisso.call(IPC.guestJoin, invite)
  const id = await host.sharingAnswer((await host.sharingGet()).requests.find((r) => r.guestName === name)!.id, true)
  await until(() => expect(nisso.state).toBe('live'))
  return { nisso, id: id! }
}
const guestOf = async (id: string) => (await host.sharingGet()).guests.find((g) => g.id === id)!
const kinds = async (id: string) => (await host.sharingLog(id)).map((r) => r.kind)

let complaints: string[]
beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'sharing-e2e-')))
  for (const d of ['host', 'folder', 'kira']) fs.mkdirSync(join(dir, d))
  folder = join(dir, 'folder')
  home = join(dir, 'kira')
  engine = new FakeEngine()
  inbox = []
  ops = []
  ends = []
  endpoints = new Map()
  layout = { ...builtinLayout(dir), root: dir, home }
  published = null
  complaints = []
  vi.spyOn(console, 'error').mockImplementation((...a) => void complaints.push(a.join(' ')))
  host = startHost()
  await host.start()
  await host.sharingSetOn(true)
})
afterEach(async () => {
  for (const end of ends.reverse()) await end()
  await host.stop()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('joining', () => {
  it('a guest comes in once the owner lets them', async () => {
    const { nisso, invite } = await joining('Anna', RULES)
    const view = await nisso.call(IPC.guestJoin, invite)
    expect(view).toMatchObject({ state: 'joining', number: expect.stringMatching(/^\d{6}$/) })
    const [request] = (await host.sharingGet()).requests
    expect(request).toMatchObject({ guestName: 'Anna', login: 'anna@example.com', number: view.number, bots: ['Kira'], accessUntil: null })
    await until(() => expect(inbox).toMatchObject([{ kind: 'guest-join', joinRequest: request.id }]))
    // Not before that, however often it is asked for.
    await new Promise((r) => setTimeout(r, 400))
    expect(nisso.state).toBe('joining')

    const id = await host.sharingAnswer(request.id, true)
    await until(() => expect(nisso.state).toBe('live'))
    expect(nisso.view).toMatchObject({ hostName: "Oscar's Mac", guestName: 'Anna', number: null, bots: [{ name: 'Kira', description: 'Writes.', state: 'ready', dailyLimit: 5, remaining: 5 }] })
    await until(() => expect(inbox).toEqual([]))
    expect(await guestOf(id!)).toMatchObject({ name: 'Anna', connected: true, shares: [{ state: 'ready' }] })
    expect(await kinds(id!)).toEqual(expect.arrayContaining(['join', 'start']))
    // Nobody can use the invite again.
    expect(await codeOf(new Nisso(await tailnet('eve@example.com')).call(IPC.guestJoin, invite))).toBe('guest.inviteRefused')
    expect(complaints).toEqual([])
  })

  it('one who is refused is told', async () => {
    const { nisso, invite } = await joining('Anna', RULES)
    await nisso.call(IPC.guestJoin, invite)
    await host.sharingAnswer((await host.sharingGet()).requests[0].id, false)
    await until(() => expect(nisso.state).toBe('ended'))
    expect((await host.sharingGet()).guests).toEqual([])
  })

  it('a host that is away refuses nobody: the same invite works once it is there', async () => {
    const { nisso, invite } = await joining('Anna', RULES)
    const port = published
    published = null
    expect(await codeOf(nisso.call(IPC.guestJoin, invite))).toBe('guest.unreachable')
    expect(nisso.state).toBeUndefined()
    published = port
    await nisso.call(IPC.guestJoin, invite)
    published = null // and it goes away once more, before the owner answers
    await host.sharingAnswer((await host.sharingGet()).requests[0].id, true)
    await new Promise((r) => setTimeout(r, 400))
    expect(nisso.state).toBe('joining')
    published = port
    await until(() => expect(nisso.state).toBe('live'))
  })

  it('a token is worth nothing under another login', async () => {
    const { nisso } = await join_('Anna')
    const token = [...JSON.parse(fs.readFileSync(join(nisso.userData, 'guest-connections.json'), 'utf8')).connections[0].token].length
    expect(token).toBeGreaterThan(0)
    // The file as it is, on the machine of someone else.
    const eve = new Nisso(await tailnet('eve@example.com'))
    const stored = JSON.parse(fs.readFileSync(join(nisso.userData, 'guest-connections.json'), 'utf8'))
    stored.connections[0].url = eve.tail.url
    fs.writeFileSync(join(eve.userData, 'guest-connections.json'), JSON.stringify(stored))
    eve.start()
    await until(() => expect(eve.state).toBe('ended'))
    expect(nisso.state).toBe('live')
  })
})

describe('talking', () => {
  it('what the guest writes reaches the bot, and what it says the guest; nobody else sees it', async () => {
    const { nisso: anna, id } = await join_('Anna')
    const { nisso: bea, id: beaId } = await join_('Bea')
    const { storedId } = await anna.create()
    expect(storedId).toBe(remoteSession(anna.view.id, atHost(storedId)))
    expect(await anna.submit(storedId, 'hello')).toEqual({ status: 'streaming' })
    await until(() => expect(anna.events('message.start')).toHaveLength(1))
    expect(engine.texts()[0]).toMatch(/^hello/)
    expect(anna.view.bots[0].remaining).toBe(4)

    engine.event(atHost(storedId), 'tool.start', { tool_id: 'c1', name: 'search_files', args: { q: 'x' } })
    engine.say(atHost(storedId), 'Hello, Anna!')
    await until(() => expect(anna.events('message.complete')).toHaveLength(1))
    expect(anna.events('message.delta')).toMatchObject([{ storedId, payload: { text: 'Hello, Anna!' } }])
    expect(anna.events('tool.start')).toMatchObject([{ payload: { name: 'search_files' } }])
    const o = await anna.open(storedId)
    expect(o.rows.map((r) => [r.role, r.content])).toEqual([['user', 'hello'], ['assistant', 'Hello, Anna!']])
    expect(o).toMatchObject({ running: false, readOnly: false, pending: [], hasOlder: false })
    expect(await anna.call(IPC.chatOlder, storedId, 2)).toMatchObject({ hasOlder: false })
    const list = await anna.call<SessionListItem[]>(IPC.sessions, { profile: anna.bot })
    expect(list.map((x) => x.id)).toEqual([storedId])

    // Bea has the same bot, and knows everything there is to know.
    expect(bea.events()).toEqual([])
    expect(await bea.call(IPC.sessions, { profile: bea.bot })).toEqual([])
    const guess = remoteSession(bea.view.id, atHost(storedId))
    for (const p of [() => bea.open(guess), () => bea.submit(guess, 'x'), () => bea.call(IPC.chatOlder, guess, 0), () => bea.call(IPC.chatInterrupt, guess), () => bea.call(IPC.chatSteer, guess, 'x')]) {
      expect(await codeOf(p())).toBe('guest.notFound')
    }
    expect(await codeOf(bea.call(IPC.chatCreate, remoteBot(bea.view.id, anna.view.bots[0].share)))).toBe('guest.notFound')
    expect(bea.view.bots[0].remaining).toBe(5)
    expect(engine.texts()).toHaveLength(1)

    // The owner reads it, and cannot write into it.
    expect(await chat.open(atHost(storedId), `share-${anna.view.bots[0].share}`)).toMatchObject({ readOnly: 'guest' })
    expect(await codeOf(chat.submit(atHost(storedId), 'x'))).toBe('sharing.guestChat')
    expect(await kinds(id)).toContain('tool')
    expect(await kinds(beaId)).not.toContain('tool')
    // Nothing of it was ever meant for a handler of the guest's own machine.
    expect(anna.local).not.toHaveBeenCalled()
    expect(await codeOf(anna.call(IPC.adminSaveSoul, anna.bot, 'x'))).toBe('guest.notHere')
  })

  it('a message with a picture does not keep the conversation from opening', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'look [image]')
    engine.say(atHost(storedId), 'I see')
    const { rows } = await nisso.open(storedId)
    expect(rows.map((r) => r.content)).toEqual([expect.stringContaining('look [image]'), 'I see'])
    expect(JSON.stringify(rows)).not.toContain('secret')
    expect((await nisso.call(IPC.chatOlder, storedId, 0)).rows).toHaveLength(2)
  })

  it('the bot asks, the guest answers', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'help')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))
    engine.ask(atHost(storedId), 'clarify', 'srq-7', { questions: [{ qid: 'q1', question: 'Which one?', choices: ['firstone', 'other'] }] })
    const request = await until(() => {
      const got = nisso.sent.find((x) => x.channel === IPC.chatRequest)
      expect(got).toBeDefined()
      return got!.args[1] as ServerRequest
    })
    expect(inbox).toEqual([]) // the owner is not asked
    await nisso.call(IPC.chatRespond, request.id, { answers: { [request.params.questions[0].qid]: 'other' }, outcome: 'submitted' })
    expect(engine.replies).toEqual([{ id: 'srq-7', result: { answers: { q1: 'other' }, outcome: 'submitted' } }])
    await until(() => expect(nisso.events('request.cancel')).toMatchObject([{ payload: { id: request.id } }]))
  })

  it('a command, a file of the host and one more than the daily limit stay with the guest', async () => {
    const { nisso, id } = await join_('Anna', { ...RULES, dailyLimit: 1 })
    const { storedId } = await nisso.create()
    for (const text of ['/model x', 'look: @file:/etc/passwd']) expect(await codeOf(nisso.submit(storedId, text))).toBe('guest.badText')
    await nisso.submit(storedId, 'egy')
    engine.say(atHost(storedId), 'two')
    expect(await codeOf(nisso.submit(storedId, 'three'))).toBe('guest.limit')
    expect(engine.texts()).toHaveLength(1)
    expect(await kinds(id)).toContain('limit')
  })

  it('new rules of the memory: the old conversation is only read', async () => {
    const { nisso, id } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'egy')
    engine.say(atHost(storedId), 'two')
    const [share] = (await guestOf(id)).shares
    expect(await codeOf(host.sharingUpdateShare(share.id, { ...RULES, memory: 'read' }, share.revision + 1))).toBe('sharing.changedMeanwhile')
    await host.sharingUpdateShare(share.id, { ...RULES, memory: 'read' }, share.revision)
    await until(() => expect(nisso.view.bots[0]).toMatchObject({ state: 'ready', rules: { memory: 'read' } }))
    expect(await nisso.open(storedId)).toMatchObject({ readOnly: 'oldRules' })
    expect(await codeOf(nisso.submit(storedId, 'three'))).toBe('guest.oldConversation')
    expect((await nisso.create()).readOnly).toBe(false)
  })

  it('a bot that is not ready says so, also for older messages', async () => {
    const { nisso, id } = await join_('Anna')
    const { storedId } = await nisso.create()
    await shares.stop((await guestOf(id)).shares[0].id)
    expect(await codeOf(nisso.call(IPC.chatOlder, storedId, 0))).toBe('guest.notReady')
    expect(await codeOf(nisso.submit(storedId, 'x'))).toBe('guest.notReady')
    await until(() => expect(nisso.view.bots[0].state).toBe('stopped'))
  })
})

describe("the guest's own tools", () => {
  it('a call belongs to the turn that the guest started, is logged by its name, and ends when the guest goes', async () => {
    // An app that answers no call: what ends the relay here is only the line.
    const { nisso, id } = await join_('Anna', { ...RULES, guestMcp: true }, false)
    const { nisso: bea } = await join_('Bea', { ...RULES, guestMcp: true }, false)
    const share = nisso.view.bots[0].share
    const turns: string[] = []
    engine.on('event', (e: { type: string; payload: { turn_id?: string } }) => void (e.type === 'message.start' && e.payload.turn_id && turns.push(e.payload.turn_id)))
    const { storedId } = await nisso.create()
    const session = atHost(storedId)
    await nisso.submit(storedId, 'look at my calendar')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))
    // The hook's id of the turn (`<session>:<task>:<8 hex>` at the pin), not the gateway's of message.start; nisso_jail
    // records it as the turn begins.
    const stamped = `${session}:${session}:0a1b2c3d`
    expect(turns[0]).not.toBe(stamped)
    expect(guestServer.turnKey(share, session, stamped)).toBeNull()
    jail.record(shares.get(share)!.profile, session, stamped)
    expect(guestServer.turnKey(bea.view.bots[0].share, session, stamped)).toBeNull()
    const key = guestServer.turnKey(share, session, stamped)
    expect(key).toEqual(expect.any(String))

    const out = guestServer.relay(share, { id: 'c1', session, key: key!, server: 'cal', tool: 'read', args: { day: 'SECRET' } }, new AbortController().signal)
    await until(async () => expect(await kinds(id)).toContain('tool'))
    nisso.tail.cut() // the guest's line drops
    expect(await out).toEqual({ ok: false, reason: 'gone' })
    expect((await host.sharingLog(id)).filter((r) => r.kind === 'tool').map((r) => r.detail)).toEqual(['cal/read'])
    expect(JSON.stringify(await host.sharingLog(id))).not.toContain('SECRET')
    engine.say(session, 'Tuesday.')
    expect(guestServer.turnKey(share, session, stamped)).toBeNull()
  })

  it('together: lent, allowed once within the guest\'s turn, and nowhere else; no key of theirs reaches the host', async () => {
    const { nisso: anna, id } = await join_('Anna', { ...RULES, guestMcp: true, memory: 'shared' })
    const { nisso: bea } = await join_('Bea', { ...RULES, guestMcp: true })
    for (const n of [anna, bea]) ownServer(n)
    const share = anna.view.bots[0].share
    const profile = shares.get(share)!.profile
    const conn = anna.view.id

    // The guest lends their server: it starts, and the host offers its tools to Anna's bot only.
    expect(await anna.call<OwnMcpView>(IPC.guestOwnMcp, conn)).toMatchObject({ allowed: true, servers: [{ name: 'echo', lent: false, state: 'off' }] })
    expect(await anna.call<OwnMcpView>(IPC.guestLendMcp, conn, 'echo', true)).toMatchObject({ servers: [{ name: 'echo', lent: true, state: 'on' }] })
    const botClient = await mcpOf(share)
    const offered = await until(async () => {
      const { tools } = await botClient.listTools()
      expect(tools.map((t) => t.name)).toContain('echo_echo')
      return tools
    })
    expect(JSON.stringify(offered)).not.toContain(ENV_SECRET) // `leak` names it in its description
    const beas = await mcpOf(bea.view.bots[0].share)
    expect((await beas.listTools()).tools).toEqual([])

    // The guest writes; the engine queues it as its own turn, announces it, and nisso_jail records and marks it.
    const { storedId } = await anna.create()
    const session = atHost(storedId)
    await anna.submit(storedId, 'mit mond a visszhang?')
    expect(engine.calls.filter((c) => c.method === 'prompt.submit').at(-1)!.params).toMatchObject({ queued: true })
    await until(() => expect(anna.events('message.start')).toHaveLength(1))
    const stamp = { session, turn: jail.begin(profile, session) }
    expect(jail.read(profile, GUEST_TOOLS_MARK).sessions).toEqual([session])

    // The bot's call reaches the guest's card; once; the result reaches the engine.
    let n = anna.questions().length
    const first = botCalls(botClient, 'echo_echo', { text: 'hello' }, stamp)
    const card = await anna.asked(n)
    expect(card).toMatchObject({ session: storedId, botName: 'Kira', hostName: "Oscar's Mac", server: 'echo', tool: 'echo', args: { text: 'hello' }, readOnly: true })
    // The banner came first: the mark was read before the call went out.
    const order = anna.sent.flatMap((x) => (x.channel === IPC.guestToolAsk ? ['card'] : x.channel === IPC.chatEvent && x.args[0].type === GUEST_TOOLS ? ['banner'] : []))
    expect(order).toEqual(['banner', 'card'])
    expect(anna.events(GUEST_TOOLS)).toMatchObject([{ storedId }])
    await anna.call(IPC.guestAnswerTool, card.id, 'once')
    expect(await first).toMatchObject({ content: [{ type: 'text', text: 'hello' }], isError: false })
    expect((await anna.open(storedId)).guestTools).toBe(true)

    // Once is once: the next call asks again. A tool that would show the key shows dots.
    n = anna.questions().length
    const leak = botCalls(botClient, 'echo_leak', {}, stamp)
    await anna.call(IPC.guestAnswerTool, (await anna.asked(n)).id, 'once')
    const leaked = textOf(await leak)
    expect(leaked).toContain('•••')
    n = anna.questions().length
    const pidCall = botCalls(botClient, 'echo_pid', {}, stamp)
    await anna.call(IPC.guestAnswerTool, (await anna.asked(n)).id, 'once')
    const pid = Number(textOf(await pidCall))
    expect(alive(pid)).toBe(true)
    // The key the host relays with, while the turn runs.
    const key = guestServer.turnKey(share, session, stamp.turn)!
    expect(key).toEqual(expect.any(String))

    // A13: after the turn, the same stamp gets nothing, and nobody is asked.
    engine.say(session, 'Visszhang.')
    jail.end(profile, stamp.turn)
    await until(() => expect(anna.events('message.complete')).toHaveLength(1))
    n = anna.questions().length
    const late = await botCalls(botClient, 'echo_echo', { text: 'late' }, stamp)
    expect(late).toMatchObject({ isError: true, content: [{ text: "The guest's tools can be used only in a turn that the guest started." }] })
    // Nor a stamp that nisso_jail never recorded, nor Anna's turn at another share's endpoint.
    expect(await botCalls(botClient, 'echo_echo', { text: 'x' }, { session, turn: `${session}:${session}:ffffffff` })).toMatchObject({ isError: true })
    expect(await botCalls(beas, 'echo_echo', { text: 'x' }, stamp)).toMatchObject({ isError: true })
    // A host that relays it all the same (modified: past its own check) with the key of the turn that ended: the
    // guest's own gate refuses it, unasked and unrun.
    const ranBefore = anna.ran.length
    expect(await guestServer.relay(share, { id: 'late-1', session, key, server: 'echo', tool: 'echo', args: { text: 'late' } }, new AbortController().signal))
      .toEqual({ ok: false, reason: 'notInTurn' })
    await new Promise((r) => setTimeout(r, 100))
    expect(anna.questions()).toHaveLength(n)
    expect(anna.ran).toHaveLength(ranBefore)

    // A14, the host's part: a call goes out only in a conversation that nisso_jail marked, so that the shared memory
    // keeps nothing of it (that the engine then keeps nothing is Task 3's engine test). Here a turn is recorded in a
    // second conversation whose mark is missing: its call is refused, unasked, and no banner shows for it.
    const other = await anna.create()
    const otherSession = atHost(other.storedId)
    await anna.submit(other.storedId, 'and here?')
    await until(() => expect(anna.events('message.start')).toHaveLength(2))
    const unmarked = { session: otherSession, turn: `${otherSession}:${otherSession}:0badc0de` }
    jail.record(profile, otherSession, unmarked.turn)
    expect(await botCalls(botClient, 'echo_echo', { text: 'x' }, unmarked)).toMatchObject({ isError: true, content: [{ text: "The guest's tools can be used only in a turn that the guest started." }] })
    expect(anna.questions()).toHaveLength(n)
    expect(anna.events(GUEST_TOOLS).map((e) => e.storedId)).toEqual([storedId])
    expect(jail.read(profile, GUEST_TOOLS_MARK).sessions).toEqual([session])
    engine.say(otherSession, 'No.')
    jail.end(profile, unmarked.turn)
    await until(() => expect(anna.events('message.complete')).toHaveLength(2))

    // Revoked in the middle of a call: the engine has its answer within 5 s, and the guest's server ends.
    await anna.submit(storedId, 'wait')
    await until(() => expect(anna.events('message.start')).toHaveLength(3))
    const second = { session, turn: jail.begin(profile, session) }
    n = anna.questions().length
    let settled = false
    const hangs = botCalls(botClient, 'echo_hang', {}, second).finally(() => void (settled = true))
    await anna.call(IPC.guestAnswerTool, (await anna.asked(n)).id, 'once')
    // It runs in the guest's server, and the engine still waits.
    await until(() => expect(anna.ran.at(-1)).toBe('echo/hang'))
    expect(settled).toBe(false)
    // What the host holds before the revoke deletes the share's profile: its turns and mark files among them. (Its
    // config.yaml, which names the endpoint and the host's own secret, is not written here: the engine is not real.)
    const before = [...files(join(dir, 'host')), ...files(home)]
    expect(before.join('\n')).toContain(session) // the share's files are there
    const from = Date.now()
    await host.sharingRevoke(id, { deleteProfile: true })
    expect(await hangs).toMatchObject({ isError: true })
    expect(Date.now() - from).toBeLessThan(5000)
    await until(() => expect(anna.state).toBe('ended'))
    await until(() => expect(alive(pid)).toBe(false))

    // A15: nothing on the host's side holds a key of the guest's: no file, no log line, no byte that came in.
    const host_ = [
      ...before, ...files(join(dir, 'host')), ...files(home), JSON.stringify(engine.calls), JSON.stringify(inbox), complaints.join('\n'),
      ...[anna, bea].flatMap((x) => x.tail.received()), leaked, JSON.stringify(offered)
    ].join('\n')
    // It is the right haystack: the result came in over HTTP, and the guest's sockets' frames are read unmasked.
    expect(host_).toContain('hello')
    expect(anna.tail.received().filter((r) => r.startsWith('GET /guest/events')).join('')).toContain('"protocol"') // its first frame, masked on the line
    for (const secret of [ENV_SECRET, ARG_SECRET]) expect(host_).not.toContain(secret)

    // Bea saw none of it.
    expect(bea.questions()).toEqual([])
    expect(bea.events(GUEST_TOOLS)).toEqual([])
    expect(bea.tail.asked.filter((p) => p.includes('mcp'))).toEqual([])
    expect(bea.state).toBe('live')
  })
})

describe('what needs the owner', () => {
  /** As the engine sends one. */
  const approval = (n: number) => ({
    request_id: `q${n}`, command: `rm -rf ${n}`, description: 'recursive delete', pattern_key: 'recursive delete', pattern_keys: ['recursive delete'],
    choices: ['once', 'session', 'always', 'deny'], allow_session: true, allow_permanent: true, timeout_s: 300
  })

  it('two approvals in a row: the guest only learns that the owner is waited for', async () => {
    const { nisso, id } = await join_('Anna')
    const { storedId } = await nisso.create()
    const at = atHost(storedId)
    await nisso.submit(storedId, 'delete it')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))

    engine.ask(at, 'approval', 'srq-1', approval(1))
    await until(() => expect(nisso.waiting()).toEqual([true]))
    expect(inbox).toMatchObject([
      { kind: 'chat-approval', requestId: 'srq-1', guest: { id, name: 'Anna', bot: 'Kira' }, request: { choices: ['once', 'deny'], asked: [{ kind: 'command', text: 'rm -rf 1' }, { kind: 'reason', text: 'recursive delete' }] } }
    ])
    expect(await nisso.open(storedId)).toMatchObject({ waiting: true, pending: [] })
    // Of what it is the guest hears nothing, and it is not theirs to answer.
    expect(JSON.stringify(nisso.sent)).not.toContain('rm -rf')
    expect(await codeOf(nisso.call(IPC.chatRespond, `${storedId}/srq-1`, { choice: 'once' }))).toBe('chat.notActive')
    expect(() => chat.respond('srq-1', { choice: 'always' })).toThrow('onceOnly')
    expect(engine.replies).toEqual([])
    chat.respond('srq-1', { choice: 'once' })
    expect(engine.replies).toEqual([{ id: 'srq-1', result: { choice: 'once' } }])
    expect(inbox).toEqual([])
    await until(() => expect(nisso.waiting().at(-1)).toBe(false))

    engine.ask(at, 'approval', 'srq-2', approval(2))
    await until(() => expect(nisso.waiting().at(-1)).toBe(true))
    expect(inbox).toMatchObject([{ requestId: 'srq-2' }])
    chat.respond('srq-2', { choice: 'deny' })
    expect(engine.replies[1]).toEqual({ id: 'srq-2', result: { choice: 'deny' } })
    await until(() => expect(nisso.waiting().at(-1)).toBe(false))
    engine.say(at, 'done')
    await until(() => expect(nisso.events('message.complete')).toHaveLength(1))
    expect((await kinds(id)).filter((k) => k === 'approval')).toHaveLength(2)
  })

  it('two at a time: the owner is waited for until both are answered', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'delete it')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))
    engine.ask(atHost(storedId), 'approval', 'srq-1', approval(1))
    engine.ask(atHost(storedId), 'approval', 'srq-2', approval(2))
    await until(() => expect(nisso.waiting()).toEqual([true]))
    chat.respond('srq-1', { choice: 'once' })
    expect(await nisso.open(storedId)).toMatchObject({ waiting: true })
    chat.respond('srq-2', { choice: 'once' })
    await until(() => expect(nisso.waiting()).toEqual([true, false]))
  })

  it('what the guest taught the bot is listed and forgotten, also when they are gone', async () => {
    const { nisso, id } = await join_('Anna', { ...RULES, memory: 'shared' })
    const { id: share } = (await guestOf(id)).shares[0]
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'remember: I drink tea')
    // The bot's memory plugin, as it runs for the share.
    fs.mkdirSync(join(home, 'nisso_memory'))
    const db = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'))
    db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, content TEXT, created_at INTEGER, retracted_at INTEGER, author TEXT);
      CREATE TABLE daily_logs (id INTEGER PRIMARY KEY, agent_id TEXT, date TEXT, content TEXT, created_at INTEGER, author TEXT);
      CREATE TABLE daily_log_memory (daily_log_id INTEGER, memory_id INTEGER)`)
    const add = db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, NULL, ?)')
    add.run(1, 'kira', "the owner's", 1, null)
    add.run(2, 'kira', 'Anna drinks tea', 2, `share-${share}`)
    add.run(3, 'kira', 'Anna lives in Rivertown', 3, `share-${share}`)
    db.close()
    engine.say(atHost(storedId), 'megjegyeztem')

    expect((await host.sharingMemories(share)).map((m) => m.text)).toEqual(['Anna lives in Rivertown', 'Anna drinks tea'])
    await host.sharingForget(share, 'm3')
    expect((await host.sharingMemories(share)).map((m) => m.text)).toEqual(['Anna drinks tea'])
    expect(await host.sharingEnded()).toEqual([])
    await host.sharingRevoke(id, { deleteProfile: true })
    expect(await host.sharingEnded()).toMatchObject([{ share, botName: 'Kira', guestName: 'Anna', memories: 1 }])
    await host.sharingForget(share, 'all')
    expect(await host.sharingEnded()).toEqual([])
    const left = new DatabaseSync(join(home, 'nisso_memory', 'memory.db'), { readOnly: true })
    expect(left.prepare('SELECT content FROM memories WHERE retracted_at IS NULL').all()).toEqual([{ content: "the owner's" }])
    left.close()
  })
})

describe.runIf(process.platform === 'darwin')('files', () => {
  const bytes = (s: string) => new Uint8Array(Buffer.from(s))

  it('one goes up, the bot gets it, and it comes down again', async () => {
    const { nisso } = await join_('Anna', { ...RULES, folder: { path: folder, write: true } })
    expect(nisso.view.bots[0].rules.folder).toEqual({ name: 'folder', write: true })
    const { storedId } = await nisso.create()
    const up = await nisso.call(IPC.chatUpload, bytes('content'), 'Éves plan.txt', nisso.bot)
    expect(fs.readFileSync(join(folder, up.path), 'utf8')).toBe('content')
    await nisso.submit(storedId, 'read it', [up.path])
    expect(engine.texts()[0]).toContain(`read it\n\n${up.path}`)
    fs.writeFileSync(join(folder, 'done.txt'), 'result')
    expect(await nisso.call(IPC.guestDownload, nisso.bot, 'done.txt')).toBe(nisso.target)
    expect(fs.readFileSync(nisso.target, 'utf8')).toBe('result')
    expect(nisso.local).not.toHaveBeenCalled()
  })

  it('one that is refused says why, and nothing of it is left', async () => {
    const { nisso } = await join_('Anna', { ...RULES, folder: { path: folder, write: false } })
    fs.symlinkSync(join(dir, 'host', 'sharing-guests.json'), join(folder, 'link'))
    expect(await codeOf(nisso.call(IPC.chatUpload, bytes('x'), 'a.txt', nisso.bot))).toBe('guest.readOnlyFolder')
    expect(fs.readdirSync(folder)).toEqual(['link'])
    for (const path of ['../host/sharing-guests.json', '/etc/passwd', 'link', 'missing.txt']) {
      expect(await codeOf(nisso.call(IPC.guestDownload, nisso.bot, path)), path).toBe('guest.notFound')
    }
    expect(fs.existsSync(nisso.target)).toBe(false)
    const { storedId } = await nisso.create()
    expect(await codeOf(nisso.submit(storedId, 'x', ['/Users/anna/secret.txt']))).toBe('guest.notFound')
    expect(engine.texts()).toEqual([])
    expect(nisso.state).toBe('live')
  })

  it('without a folder there is none to reach', async () => {
    const { nisso } = await join_('Anna')
    expect(await codeOf(nisso.call(IPC.chatUpload, bytes('x'), 'a.txt', nisso.bot))).toBe('guest.readOnlyFolder')
    expect(await codeOf(nisso.call(IPC.guestDownload, nisso.bot, 'a.txt'))).toBe('guest.notFound')
  })
})

describe('when it breaks off', () => {
  it('a message whose answer is lost is sent again, and arrives once', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    nisso.tail.loseAnswer('/guest/rpc/submit')
    expect(await nisso.submit(storedId, 'only once')).toMatchObject({ status: expect.stringMatching(/streaming|queued/) })
    expect(nisso.tail.asked.filter((p) => p === '/guest/rpc/submit')).toHaveLength(2)
    expect(engine.texts()).toHaveLength(1)
    expect(nisso.view.bots[0].remaining).toBe(4)
    engine.say(atHost(storedId), 'got it')
    await until(() => expect(nisso.events('message.complete')).toHaveLength(1))
  })

  it('also when the line was down meanwhile; what was said then is there when it is back', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    const port = published
    nisso.tail.loseAnswer('/guest/rpc/submit')
    const sent = nisso.submit(storedId, 'only once')
    await until(() => expect(engine.texts()).toHaveLength(1))
    published = null
    nisso.tail.cut()
    await until(() => expect(nisso.state).not.toBe('live'))
    engine.say(atHost(storedId), 'done meanwhile')
    published = port
    await sent
    expect(engine.texts()).toHaveLength(1)
    await until(() => expect(nisso.events('resync')).not.toEqual([]))
    expect((await nisso.open(storedId)).rows.map((r) => r.content)).toEqual(['only once', 'done meanwhile'])
  })

  it('sharing goes off and on: the guest needs no new invite', async () => {
    const { nisso, id } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'long work')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))
    const before = fs.readFileSync(join(nisso.userData, 'guest-connections.json'), 'utf8')
    expect(await host.sharingSetOn(false)).toMatchObject({ on: false, problem: null, address: null })
    expect(published).toBeNull()
    expect(engine.count('session.interrupt')).toBeGreaterThan(0)
    await until(() => expect(nisso.state).toBe('unreachable'))
    expect(await codeOf(nisso.submit(storedId, 'x'))).toBe('guest.unreachable')
    await host.sharingSetOn(true)
    await until(() => expect(nisso.state).toBe('live'))
    const tokenOf = (s: string) => JSON.parse(s).connections[0].token
    expect(tokenOf(fs.readFileSync(join(nisso.userData, 'guest-connections.json'), 'utf8'))).toBe(tokenOf(before))
    await until(async () => expect((await guestOf(id)).shares[0].state).toBe('ready'))
    await nisso.submit(storedId, 'and on')
    expect(engine.texts()).toHaveLength(2)
  })

  it('both apps are ended by force and begin again', async () => {
    const { nisso } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'egy')
    engine.say(atHost(storedId), 'two')
    nisso.connections.close()
    // What a killed app leaves: its files. Its sockets die with it, and what it published still leads here.
    const file = join(dir, 'host', 'sharing-published.json')
    const left = fs.readFileSync(file, 'utf8')
    await host.stop()
    fs.writeFileSync(file, left)
    engine.removeAllListeners()
    host = startHost()
    void shares.recover()
    await host.start()
    nisso.start()
    await until(() => expect(nisso.state).toBe('live'))
    await shares.serveChanged()
    await until(() => expect(nisso.view.bots[0].state).toBe('ready'))
    expect((await nisso.call<SessionListItem[]>(IPC.sessions, { profile: nisso.bot })).map((s) => s.id)).toEqual([storedId])
    expect((await nisso.open(storedId)).rows.map((r) => r.content)).toEqual(['egy', 'two'])
    await nisso.submit(storedId, 'three')
    expect(engine.texts()).toHaveLength(2)
  })

  it('a quit waits until nothing leads here any more, and the guest stays one', async () => {
    const { nisso } = await join_('Anna')
    const app = Object.assign(new EventEmitter(), { quit: vi.fn() })
    startSharing(app as never, host)
    const e = { preventDefault: vi.fn() }
    app.emit('before-quit', e)
    expect(e.preventDefault).toHaveBeenCalledTimes(1)
    await until(() => expect(app.quit).toHaveBeenCalledTimes(1))
    expect(published).toBeNull()
    await until(() => expect(nisso.state).toBe('unreachable'))
    app.emit('before-quit', e)
    expect(e.preventDefault).toHaveBeenCalledTimes(1)
  })
})

describe('the end of it', () => {
  it('suspended in the middle of a turn, and taken back', async () => {
    const { nisso, id } = await join_('Anna')
    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'get going')
    await until(() => expect(nisso.events('message.start')).toHaveLength(1))
    expect(await host.sharingSuspend(id, true)).toEqual({ stopped: true })
    expect(engine.count('session.interrupt')).toBeGreaterThan(0)
    expect(ops).toContain('stopProcesses')
    await until(() => expect(nisso.state).toBe('suspended'))
    expect(await codeOf(nisso.submit(storedId, 'x'))).toBe('guest.suspended')
    await host.sharingSuspend(id, false)
    await nisso.call(IPC.guestRetry, nisso.view.id)
    await until(() => expect(nisso.state).toBe('live'))
    await until(() => expect(nisso.view.bots[0].state).toBe('ready'))
    await nisso.submit(storedId, 'just now')
    expect(engine.texts()).toHaveLength(2)
    expect(await kinds(id)).toEqual(expect.arrayContaining(['suspend', 'resume']))
  })

  it('a day that has passed', async () => {
    const { nisso, id } = await join_('Anna')
    await host.sharingSetGuest(id, { expiresAt: Date.now() + 200 })
    await until(() => expect(nisso.state).toBe('expired'))
    expect(await codeOf(nisso.create())).toBe('guest.expired')
    expect(await guestOf(id)).toMatchObject({ state: 'expired' })
  })

  it('revoked in the middle of a turn: over within 5 s, for good', async () => {
    const { nisso, id } = await join_('Anna')
    const { nisso: bea } = await join_('Bea')
    const { storedId } = await nisso.create()
    const theirs = await bea.create()
    await nisso.submit(storedId, 'get going')
    await bea.submit(theirs.storedId, 'te is')
    await until(() => expect(bea.events('message.start')).toHaveLength(1))
    const from = Date.now()
    expect(await host.sharingRevoke(id, { deleteProfile: true })).toEqual({ stopped: true })
    await until(() => expect(nisso.state).toBe('ended'))
    expect(Date.now() - from).toBeLessThan(5000)
    const runtime = (s: string) => engine.sessions.get(atHost(s))!.runtime
    expect(engine.calls.filter((c) => c.method === 'session.interrupt').map((c) => c.params.session_id)).toEqual(expect.arrayContaining([runtime(storedId)]))
    expect(engine.calls.some((c) => c.method === 'session.interrupt' && c.params.session_id === runtime(theirs.storedId))).toBe(false)
    expect(ops).toEqual(expect.arrayContaining(['stopProcesses', 'deleteProfile']))
    const [stored] = JSON.parse(fs.readFileSync(join(nisso.userData, 'guest-connections.json'), 'utf8')).connections
    expect(stored).toMatchObject({ phase: 'ended', token: null })
    expect(await codeOf(nisso.submit(storedId, 'x'))).toBe('guest.refused')
    expect((await host.sharingGet()).guests.map((g) => g.name)).toEqual(['Bea'])
    expect(bea.state).toBe('live')
    engine.say(atHost(theirs.storedId), 'done')
    await until(() => expect(bea.events('message.complete')).toHaveLength(1))
  })
})

describe.runIf(process.platform === 'darwin')('from the internet', () => {
  const doorOf = async () => (await host.sharingGet()).door!
  const lookup = dns.lookup
  beforeEach(async () => {
    if (!REAL_FUNNEL) return
    // This Mac is on the tailnet itself; its guest is to see the address as somebody who is not.
    Object.assign(dns, {
      lookup: (name: string, o: any, cb: any) => {
        if (!name.endsWith('.ts.net')) return (lookup as any)(name, o, cb)
        const done = typeof o === 'function' ? o : cb
        publicAddresses(name).then((all) => {
          const found = all.map((address) => ({ address, family: net.isIP(address) })).filter((a) => a.family === 4)
          if (o?.all) done(null, found)
          else done(null, found[0].address, 4)
        }, done)
      }
    })
  })
  afterEach(() => void Object.assign(dns, { lookup }))
  const TIME = REAL_FUNNEL ? 20 * 60_000 : 15_000

  it('a guest comes in, talks, sends and gets files, outlives a restart of the host, and is told when it is over', async () => {
    expect(await doorOf()).toEqual({ state: 'closed', address: null, problem: null })
    const { nisso, id, invite } = await joinPublic('Anna', { ...RULES, folder: { path: folder, write: true } })
    expect((await doorOf()).state).toBe('open')
    if (REAL_FUNNEL) expect((await doorOf()).address).toMatch(/^https:\/\/.*\.ts\.net/)
    expect(nisso.view).toMatchObject({ door: 'public', hostName: "Oscar's Mac" })

    const { storedId } = await nisso.create()
    await nisso.submit(storedId, 'Hello')
    await until(() => expect(engine.texts()).toHaveLength(1))
    engine.say(atHost(storedId), 'Hello, Anna')
    await until(() => expect(nisso.events('message.delta').map((e) => e.payload.text)).toEqual(['Hello, Anna']))

    const big = crypto.randomBytes(25 * 1024 * 1024)
    const up = await nisso.call(IPC.chatUpload, new Uint8Array(big), 'big.bin', nisso.bot)
    expect(fs.readFileSync(join(folder, up.path)).equals(big)).toBe(true)
    expect(await nisso.call(IPC.guestDownload, nisso.bot, up.path)).toBe(nisso.target)
    expect(fs.readFileSync(nisso.target).equals(big)).toBe(true)

    await host.stop()
    await until(() => expect(nisso.state).not.toBe('live'))
    const before = REAL_FUNNEL ? null : publicPort
    host = startHost()
    await host.start()
    // A free port is another one each time; a published address stays. The stand-in's guest is led on.
    if (before === null) await until(() => expect(nisso.state).toBe('live'))
    else await until(async () => expect((await doorOf()).state).toBe('open'))

    if (REAL_FUNNEL) {
      await host.sharingRevoke(id, { deleteProfile: true })
      await until(() => expect(nisso.state).toBe('ended'))
    }
    // The code was used up, and none of what is secret went into a file or a log.
    const other = new Nisso({ url: '', cut: () => undefined, loseAnswer: () => undefined, asked: [], received: () => [] })
    if (REAL_FUNNEL) expect(await codeOf(other.call(IPC.guestJoin, invite))).toBe('guest.inviteRefused')
    const { code } = parseInvite(invite, true)!
    for (const text of [...files(join(dir, 'host')), ...complaints]) expect(text).not.toContain(code)
  }, TIME)

  it('revoked: told at once, and for good', async () => {
    const { nisso, id, invite } = await joinPublic('Anna')
    await host.sharingRevoke(id, { deleteProfile: true })
    await until(() => expect(nisso.state).toBe('ended'))
    const other = new Nisso({ url: '', cut: () => undefined, loseAnswer: () => undefined, asked: [], received: () => [] })
    expect(await codeOf(other.call(IPC.guestJoin, invite))).toBe('guest.inviteRefused')
    expect((await doorOf()).state).toBe('open') // whoever was away may still hear it
    await host.sharingSetOn(false)
    expect(await doorOf()).toEqual({ state: 'closed', address: null, problem: null })
  }, TIME)

  it('both ways in, side by side: neither guest reaches the other’s', async () => {
    const anna = await joinPublic('Anna')
    const ben = await join_('Ben')
    const { storedId } = await anna.nisso.create()
    const theirs = `${storedId.split(':')[0]}:${ben.nisso.view!.id}:${atHost(storedId)}`
    expect(await codeOf(ben.nisso.open(theirs))).not.toBe('done')
    await host.sharingSuspend(anna.id, true)
    await until(() => expect(anna.nisso.state).not.toBe('live'))
    expect(ben.nisso.state).toBe('live')
  }, TIME)
})

it('the phone reaches nothing of it, and can still answer what a guest’s bot asks the owner', async () => {
  const { nisso: anna } = await join_('Anna')
  const { storedId } = await anna.create()
  const pushed: string[] = []
  const hostTable = sharingHostHandlers({ services: { sharingHost: host } as never, userData: dir, send: () => undefined, pickFolder: async () => null })
  // The worst case: a table that holds all of it.
  const handlers: Handlers = { ...hostTable, ...sharingGuestHandlers(anna.connections), [IPC.chatRespond]: async (id, result) => chat.respond(id, result), [IPC.chatCreate]: async () => null, [IPC.inbox]: async () => inbox }
  const reached = vi.fn()
  for (const [channel, f] of Object.entries(handlers)) handlers[channel] = (...a) => (reached(channel), f(...a))
  let stored: unknown = null
  const devices = new DeviceStore({ read: (x: unknown) => stored ?? x, write: (x: unknown) => void (stored = x) } as unknown as StateFile)
  const gone = { open: async () => { throw new Error('no') }, close: () => undefined, create: vi.fn(async () => { throw new Error('no such profile') }), clientGone: () => undefined, pendingMethod: () => undefined }
  const bridge = await startBridge({
    handlers, devices, chat: gone as never, broadcaster: { send: (ch: string) => void pushed.push(ch), addSink: () => () => undefined } as never,
    snapshot: () => ({ conn: null, inbox: [] }), staticDir: dir, ownerLogin: () => 'owner@example.com', devMode: false, port: 0
  })
  ends.push(() => bridge.close())
  const { token } = devices.exchange(devices.startPairing().code, 'iPhone')!
  const ask = async (key: string, args: unknown[]): Promise<{ status: number; body: any }> => {
    const r = await fetch(`http://127.0.0.1:${bridge.port}/api/rpc/${key}`, {
      method: 'POST', body: JSON.stringify({ args }),
      headers: { 'content-type': 'application/json', 'Tailscale-User-Login': 'owner@example.com', Authorization: `Bearer ${token}` }
    })
    return { status: r.status, body: await r.json() }
  }
  expect((await ask('inbox', [])).status).toBe(200) // it is the phone, and it is let in
  reached.mockClear()
  for (const key of [...SHARING_HOST_METHODS, ...SHARING_GUEST_METHODS, 'sharingAvailable']) {
    const r = await ask(key, ['x', true])
    expect([key, r.status, r.body.error]).toEqual([key, 403, encodeError('mobile.macOnly')])
  }
  expect(reached).not.toHaveBeenCalled()
  // A lent bot is nobody there.
  const before = anna.tail.asked.length
  expect((await ask('chatCreate', [anna.bot])).body.ok).toBe(false)
  expect(gone.create).toHaveBeenCalledTimes(1) // asked of this machine, which knows no such bot
  expect(anna.tail.asked).toHaveLength(before)
  expect(engine.sessions.size).toBe(1)
  expect(pushed).toEqual([])
  await anna.submit(storedId, 'delete it')
  engine.ask(atHost(storedId), 'approval', 'srq-1', { request_id: 'q1', command: 'rm -rf x', description: 'recursive delete', pattern_key: 'recursive delete', pattern_keys: ['recursive delete'], choices: ['once', 'always', 'deny'] })
  await until(() => expect(anna.waiting()).toEqual([true]))
  expect((await ask('chatRespond', ['srq-1', { choice: 'always' }])).body.ok).toBe(false)
  expect((await ask('chatRespond', ['srq-1', { choice: 'once' }])).body.ok).toBe(true)
  expect(engine.replies).toEqual([{ id: 'srq-1', result: { choice: 'once' } }])
  await until(() => expect(anna.waiting()).toEqual([true, false]))
  expect((await host.sharingGet()).on).toBe(true)
})
