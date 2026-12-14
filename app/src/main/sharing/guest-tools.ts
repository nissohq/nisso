import crypto, { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { Share } from '../../shared/sharing'
import { GUEST_MCP_LIMITS, GUEST_MCP_TIMES, parseOffer, type GuestToolCall, type GuestToolOutcome, type OfferedServer, type OfferedTool } from '../../shared/sharing-protocol'

// The guest's own tools, for the bot of a share: one loopback MCP endpoint (Streamable HTTP, a session for each engine
// connection) at /guest-tools/<share id>, with a bearer secret of the share's. A call runs only within a turn that the
// guest started, in a conversation that the engine marked, and goes over the guest's socket to the guest's app.

export interface GuestToolsDeps {
  /** The share, when guest tools may be used now: ready, guestMcp, its guest in and connected. */
  share(id: string): Share | null
  /** The engine's mark file of that profile holds the session. Unreadable: true. */
  marked(profile: string, session: string): boolean
  /** The key of the guest message that started this running turn of a conversation of this share; null for none, and
   * for a turn of another share's. */
  turnKey(share: string, session: string, turn: string): string | null
  /** To the guest and back. */
  relay(share: string, call: GuestToolCall, signal: AbortSignal): Promise<GuestToolOutcome>
}

export interface GuestToolsOptions {
  /** How long a call waits for the guest; tests only. */
  relayMs?: number
  /** An engine session that asked nothing for this long, with no stream open, is gone (its process ended). */
  idleMs?: number
}

const HOST = '127.0.0.1'
const PATH = /^\/guest-tools\/([0-9a-f]{16})$/
const SHARE_ID = /^[0-9a-f]{16}$/
const BEARER = /^Bearer ([A-Za-z0-9_-]{32,256})$/
/** What nisso_jail's pre_tool_call hook adds to every call of a guest tool: `{ session, turn }` of the engine. */
const TURN_ARG = '_nisso_turn'
const STAMP = /^[\x21-\x7e]{1,256}$/
const IDLE_MS = 10 * 60_000
/** The engine keeps one session per process; more are left over from processes that ended. */
const SESSIONS_PER_SHARE = 8

/** For the bot: plain words, and nothing of the guest's. */
const SAY = {
  gone: "The guest's tools cannot be used now: the guest is not connected, or this share does not allow them.",
  notOffered: 'The guest does not offer this tool now.',
  notInTurn: "The guest's tools can be used only in a turn that the guest started.",
  tooBig: "The arguments are too large for the guest's tool.",
  refused: 'The guest did not allow this call.',
  failed: "The guest's tool could not be run.",
  timeout: 'The guest did not answer in time.'
} as const
const REASONS: Record<Extract<GuestToolOutcome, { ok: false }>['reason'], string> = {
  refused: SAY.refused, notOffered: SAY.notOffered, notInTurn: SAY.notInTurn, failed: SAY.failed, timeout: SAY.timeout, gone: SAY.gone
}

const digest = (secret: string): Buffer => crypto.createHash('sha256').update(secret).digest()
const same = (a: Buffer, b: Buffer): boolean => crypto.timingSafeEqual(a, b)
const said = (text: string, isError: boolean): CallToolResult => ({ content: [{ type: 'text', text }], isError })

interface Offered {
  server: string
  tool: string
  def: OfferedTool
}

interface Session {
  share: string
  transport: StreamableHTTPServerTransport
  mcp: McpServer
  seen: number
  streams: number
}

interface ShareState {
  /** The secret of this start of the share (kept only in memory), and its digest; null: none. */
  secret: string | null
  key: Buffer | null
  offer: Map<string, Offered>
  sessions: Set<Session>
  calls: Set<AbortController>
}

/** `<server>_<tool>`, cut to 64 and made unique, in the order offered. */
function named(servers: OfferedServer[]): Map<string, Offered> {
  const out = new Map<string, Offered>()
  for (const s of servers) {
    for (const t of s.tools) {
      const base = `${s.name}_${t.name}`.slice(0, 64)
      let name = base
      for (let i = 2; out.has(name); i++) {
        const tail = `_${i}`
        name = base.slice(0, 64 - tail.length) + tail
      }
      out.set(name, { server: s.name, tool: t.name, def: t })
    }
  }
  return out
}

/** `{ session, turn }` as the hook writes it; null for anything else. */
function stampOf(v: unknown): { session: string; turn: string } | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const { session, turn } = v as Record<string, unknown>
  return typeof session === 'string' && typeof turn === 'string' && STAMP.test(session) && STAMP.test(turn) ? { session, turn } : null
}

export class GuestTools {
  static readonly RELAY_MS = GUEST_MCP_TIMES.relay

  private server: http.Server | null = null
  private port = 0
  private readonly shares = new Map<string, ShareState>()
  private readonly sessions = new Map<string, Session>()
  private sweep: ReturnType<typeof setInterval> | null = null
  /** The calls under way, so that each ending one is answered before its session goes. */
  private readonly running = new Set<Promise<CallToolResult>>()
  private readonly relayMs: number
  private readonly idleMs: number

  constructor(
    private readonly d: GuestToolsDeps,
    o: GuestToolsOptions = {}
  ) {
    this.relayMs = o.relayMs ?? GuestTools.RELAY_MS
    this.idleMs = o.idleMs ?? IDLE_MS
  }

  /** 127.0.0.1, port 0. */
  async start(): Promise<void> {
    if (this.server) return
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        // The message only: never the request, which carries the secret.
        console.error('Guest tools: a request failed:', e instanceof Error ? e.message : 'unknown error')
        if (!res.headersSent) res.writeHead(500, { 'content-length': '0' }).end()
        else res.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, HOST, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.port = (server.address() as AddressInfo).port
    this.server = server
    this.sweep = setInterval(() => this.forgetIdle(), Math.min(this.idleMs, 60_000))
    this.sweep.unref?.()
  }

  async close(): Promise<void> {
    const { server } = this
    this.server = null
    if (this.sweep) clearInterval(this.sweep)
    this.sweep = null
    for (const st of this.shares.values()) {
      // A new start of the endpoint gives each share a new secret, and the guest offers again.
      st.secret = null
      st.key = null
      st.offer = new Map()
      for (const c of st.calls) c.abort('gone')
    }
    await Promise.allSettled([...this.running])
    await new Promise((r) => setImmediate(r))
    await Promise.all([...this.sessions.values()].map((s) => this.end(s)))
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  /** `fresh` (the share starts: its engine processes went): a new secret, and the old one stops working, also for the
   * sessions opened with it. Otherwise the share's secret, so that an engine that runs can always open a session again;
   * a new one if it has none. Null while not listening. */
  endpointFor(share: string, o: { fresh: boolean } = { fresh: true }): { url: string; secret: string } | null {
    if (!this.server || !SHARE_ID.test(share)) return null
    const st = this.state(share)
    if (o.fresh || st.secret === null) {
      st.secret = crypto.randomBytes(32).toString('base64url')
      st.key = digest(st.secret)
    }
    return { url: `http://${HOST}:${this.port}/guest-tools/${share}`, secret: st.secret }
  }

  /** Replaces the share's offer; tells each live engine connection that the list changed. Returns the tools offered. */
  setOffer(share: string, servers: OfferedServer[]): number {
    const st = this.state(share)
    st.offer = named(parseOffer(servers) ?? [])
    this.changed(st)
    return st.offer.size
  }

  /** The offer goes; open calls end as 'gone'. */
  clear(share: string): void {
    const st = this.shares.get(share)
    if (!st) return
    st.offer = new Map()
    for (const c of st.calls) c.abort('gone')
    this.changed(st)
  }

  /** The share stopped, ended, or no longer allows them, or its guest may not come in: its secret, sessions and offer go,
   * and open calls end as 'gone'. Its next start gets a new secret. */
  forget(share: string): void {
    const st = this.shares.get(share)
    if (!st) return
    this.shares.delete(share)
    for (const c of st.calls) c.abort('gone')
    // Each call that ends now is answered before its session goes.
    void Promise.allSettled([...this.running])
      .then(() => new Promise((r) => setImmediate(r)))
      .then(() => Promise.all([...st.sessions].map((s) => this.end(s))))
  }

  /** The shares it holds anything of. */
  known(): string[] {
    return [...this.shares.keys()]
  }

  private state(share: string): ShareState {
    let st = this.shares.get(share)
    if (!st) {
      st = { secret: null, key: null, offer: new Map(), sessions: new Set(), calls: new Set() }
      this.shares.set(share, st)
    }
    return st
  }

  private changed(st: ShareState): void {
    for (const s of st.sessions) void s.mcp.server.sendToolListChanged().catch(() => undefined)
  }

  // ---- HTTP

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // The same empty answer whatever the cause.
    const deny = (status: 401 | 403 | 404): void => void res.writeHead(status, { 'content-length': '0' }).end()
    const id = PATH.exec(req.url ?? '')?.[1]
    if (!id || !this.server) return deny(404)
    // The engine never sends Origin; a browser's page does. And only the address it was given, against DNS rebinding.
    if (req.headers.origin !== undefined || req.headers.host !== `${HOST}:${this.port}`) return deny(403)
    const secret = BEARER.exec(req.headers.authorization ?? '')?.[1]
    if (!secret) return deny(401)
    // Only the secret of this start of the share: one of a start before is refused, also in a session it opened.
    const st = this.shares.get(id)
    if (!st?.key || !same(st.key, digest(secret))) return deny(401)
    const sid = req.headers['mcp-session-id']
    if (typeof sid === 'string') {
      const s = this.sessions.get(sid)
      // A session that is gone: the engine opens a new one.
      if (!s || s.share !== id) return deny(404)
      s.seen = Date.now()
      if (req.method === 'GET') this.onStream(s, res)
      await s.transport.handleRequest(req, res)
      return
    }
    if (req.method !== 'POST') return deny(404)
    await this.open(id, req, res)
  }

  /** A new engine connection: its own MCP session. */
  private async open(share: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const mcp = new McpServer({ name: 'nisso-guest-tools', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } })
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: this.list(share) }))
    mcp.server.setRequestHandler(CallToolRequestSchema, (r, extra) => {
      const p = this.call(share, r.params.name, r.params.arguments, extra.signal)
      this.running.add(p)
      void p.finally(() => this.running.delete(p))
      return p
    })
    let s: Session | null = null
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableDnsRebindingProtection: true,
      allowedHosts: [`${HOST}:${this.port}`],
      onsessioninitialized: (sid) => {
        const st = this.shares.get(share)
        if (!this.server || !st) return void this.end({ share, transport, mcp, seen: 0, streams: 0 })
        s = { share, transport, mcp, seen: Date.now(), streams: 0 }
        this.sessions.set(sid, s)
        st.sessions.add(s)
        if (st.sessions.size > SESSIONS_PER_SHARE) {
          // The oldest one that is idle goes first; one with a stream open only when all have one.
          const others = [...st.sessions].filter((x) => x !== s).sort((a, b) => Number(a.streams > 0) - Number(b.streams > 0) || a.seen - b.seen)
          void this.end(others[0])
        }
      }
    })
    transport.onclose = () => {
      if (s) this.unlist(s)
    }
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
    // Anything but an initialize opens nothing.
    if (!s) await this.end({ share, transport, mcp, seen: 0, streams: 0 })
  }

  /** The engine's stream for what the server says by itself: it is told at once that the list may have changed, as a
   * reconnect keeps the names it had (Task 1), and whatever was said while no stream was open is lost. */
  private onStream(s: Session, res: http.ServerResponse): void {
    // Guarded by guest-tools.test.ts "tells each engine that the list changed: as its stream opens, …".
    const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => http.ServerResponse
    ;(res as unknown as { writeHead: (...a: unknown[]) => http.ServerResponse }).writeHead = (...a: unknown[]) => {
      const out = writeHead(...a)
      if (res.statusCode === 200) {
        s.streams++
        res.once('close', () => {
          s.streams--
          s.seen = Date.now()
        })
        setImmediate(() => void s.mcp.server.sendToolListChanged().catch(() => undefined))
      }
      return out
    }
  }

  private unlist(s: Session): void {
    const sid = s.transport.sessionId
    if (sid !== undefined && this.sessions.get(sid) === s) this.sessions.delete(sid)
    this.shares.get(s.share)?.sessions.delete(s)
  }

  private async end(s: Session): Promise<void> {
    this.unlist(s)
    await s.transport.close().catch(() => undefined)
    await s.mcp.close().catch(() => undefined)
  }

  private forgetIdle(): void {
    const old = Date.now() - this.idleMs
    for (const s of [...this.sessions.values()]) if (s.streams === 0 && s.seen < old) void this.end(s)
  }

  // ---- MCP

  private list(share: string): Tool[] {
    const st = this.shares.get(share)
    if (!st || !this.allowed(share)) return []
    return [...st.offer].map(([name, { def }]) => ({
      name,
      description: def.description,
      inputSchema: { ...def.inputSchema, type: 'object' as const },
      annotations: { readOnlyHint: def.readOnly }
    }))
  }

  private allowed(share: string): Share | null {
    try {
      return this.d.share(share)
    } catch {
      return null
    }
  }

  private async call(share: string, name: string, args: Record<string, unknown> | undefined, engine: AbortSignal): Promise<CallToolResult> {
    const s = this.allowed(share)
    const st = this.shares.get(share)
    if (!s || !st) return said(SAY.gone, true)
    const tool = st.offer.get(name)
    if (!tool) return said(SAY.notOffered, true)
    // A call that the hook did not stamp (it raised, say) never goes out.
    const stamp = stampOf(args?.[TURN_ARG])
    if (!stamp) return said(SAY.notInTurn, true)
    const rest: Record<string, unknown> = { ...args }
    delete rest[TURN_ARG]
    if (JSON.stringify(rest).length > GUEST_MCP_LIMITS.args) return said(SAY.tooBig, true)
    let key: string | null
    try {
      // Marked: the turn's hook ran, so the shared memory gets nothing of this conversation.
      key = this.d.marked(s.profile, stamp.session) ? this.d.turnKey(share, stamp.session, stamp.turn) : null
    } catch {
      key = null
    }
    if (!key) return said(SAY.notInTurn, true)

    const stop = new AbortController()
    st.calls.add(stop)
    const timer = setTimeout(() => stop.abort('timeout'), this.relayMs)
    const cancelled = (): void => stop.abort('gone')
    engine.addEventListener('abort', cancelled, { once: true })
    const ended = new Promise<GuestToolOutcome>((resolve) => {
      const done = (): void => resolve({ ok: false, reason: stop.signal.reason === 'timeout' ? 'timeout' : 'gone' })
      if (stop.signal.aborted) done()
      else stop.signal.addEventListener('abort', done, { once: true })
    })
    try {
      const call: GuestToolCall = { id: randomUUID(), session: stamp.session, key, server: tool.server, tool: tool.tool, args: rest }
      const outcome = await Promise.race([this.d.relay(share, call, stop.signal), ended])
      if (!outcome.ok) return said(REASONS[outcome.reason] ?? SAY.failed, true)
      if (typeof outcome.text !== 'string') return said(SAY.failed, true)
      // What the guest's app left out (pictures, files) is said, so that the bot does not take the text for all of it.
      const n = Number.isSafeInteger(outcome.dropped) && outcome.dropped > 0 ? outcome.dropped : 0
      const note = n ? `[${n} non-text part${n === 1 ? '' : 's'} left out]` : ''
      const text = outcome.text.slice(0, GUEST_MCP_LIMITS.result - (note ? note.length + 1 : 0))
      return said(note ? (text ? `${text}\n${note}` : note) : text, outcome.isError === true)
    } catch {
      return said(SAY.failed, true)
    } finally {
      clearTimeout(timer)
      engine.removeEventListener('abort', cancelled)
      st.calls.delete(stop)
    }
  }
}
