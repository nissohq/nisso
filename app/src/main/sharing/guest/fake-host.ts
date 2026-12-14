// For tests only: a host that answers the routes of shared/sharing-protocol.ts over loopback, and a clock that moves
// when told to. What it does can be replaced: one method (`rpc`), or a whole route (`raw`).
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  GUEST_CLOSE, GUEST_PROTOCOL, GUEST_STATUS, makeInvite, parseOffer,
  type ClaimAsk, type EventsAsk, type GateFailure, type GuestAnswer, type GuestBot, type GuestErrorCode,
  type GuestHello, type GuestOpened, type GuestToolCall, type GuestToolOutcome, type OfferedServer, type GuestPush, type GuestRpc, type JoinAnswer, type JoinAsk, type UploadAnswer
} from '../../../shared/sharing-protocol'
import type { Clock } from './clock'

export class FakeClock implements Clock {
  private t = 1_800_000_000_000
  private timers: { at: number; cb: () => void }[] = []

  now(): number {
    return this.t
  }

  after(ms: number, cb: () => void): () => void {
    const timer = { at: this.t + ms, cb }
    this.timers.push(timer)
    return () => void (this.timers = this.timers.filter((x) => x !== timer))
  }

  /** How many timers wait. */
  get waiting(): number {
    return this.timers.length
  }

  /** Moves the time, and calls what falls due, in order. */
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.timers = this.timers.filter((x) => x !== due)
      this.t = Math.max(this.t, due.at)
      due.cb()
    }
    this.t = end
  }
}

/** Waits (in real time) until it is so. */
export async function until(is: () => unknown, what = 'it never came'): Promise<void> {
  const end = Date.now() + 4000
  while (!is()) {
    if (Date.now() > end) throw new Error(what)
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Long enough for what is on its way over loopback to arrive. */
export const settle = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Thrown by a method of `FakeHost.rpc`: the host's answer is this error. */
export class HostError extends Error {
  constructor(readonly code: GuestErrorCode | string) {
    super(code)
  }
}

export const fakeBot = (o: Partial<GuestBot> = {}): GuestBot => ({
  share: 'aaaa000000000001', name: 'Rob', description: 'Helps', avatar: null, state: 'ready',
  rules: { memory: 'own', folder: { name: 'common', write: true }, terminal: false, webSearch: true, mcp: [], guestMcp: false },
  dailyLimit: 50, remaining: 50, ...o
})

export const fakeOpened = (o: Partial<GuestOpened> = {}): GuestOpened => ({
  id: 's1', share: 'aaaa000000000001', title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: [], waiting: false, guestTools: false, ...o
})

type RpcImpl = { [M in keyof GuestRpc]: (...a: Parameters<GuestRpc[M]>) => ReturnType<GuestRpc[M]> | Promise<ReturnType<GuestRpc[M]>> }
interface Request { secret: string; device: string; state: 'waiting' | 'refused' | 'approved' | 'done' }
type Raw = (req: http.IncomingMessage, res: http.ServerResponse) => void

/** Of one guest, however often it joins: there is one token. */
export class FakeHost {
  port = 0
  readonly token = `tok_${randomBytes(16).toString('hex')}`
  guest: 'active' | 'suspended' | 'expired' | 'revoked' = 'active'
  protocol = GUEST_PROTOCOL
  hello: Omit<GuestHello, 'protocol'> = { hostName: 'Oscar', guestName: 'Anna', expiresAt: null, bots: [fakeBot()] }
  readonly codes = new Set<string>()
  readonly requests = new Map<string, Request>()
  /** Every request that came, the socket too (`WS /guest/events`). */
  readonly seen: { route: string; authorization: string | null; url: string; body: string }[] = []
  /** The sockets that got in, and the first message of each. */
  readonly sockets = new Set<WebSocket>()
  readonly firsts: unknown[] = []
  readonly sessions = new Map<string, GuestOpened>()
  readonly submitted: { session: string; text: string; files: string[]; key: string; steer: boolean }[] = []
  readonly answered: { session: string; question: string; answer: unknown }[] = []
  readonly offers: { share: string; servers: OfferedServer[] }[] = []
  readonly results: { call: string; outcome: GuestToolOutcome }[] = []
  /** `<share>/<path>` */
  readonly files = new Map<string, Buffer>()
  readonly rpc: RpcImpl
  /** A route (`POST /guest/join`, `POST /guest/rpc/hello`, `WS /guest/events`) answered by the test. */
  readonly raw = new Map<string, Raw>()
  private server: http.Server | null = null
  private nextSession = 1

  private constructor() {
    const session = (id: string): GuestOpened => {
      const s = this.sessions.get(id)
      if (!s) throw new HostError('notFound')
      return s
    }
    const take = (id: string, text: string, files: string[], key: string, steer: boolean): void => {
      session(id)
      if (!this.submitted.some((x) => x.key === key)) this.submitted.push({ session: id, text, files, key, steer })
    }
    const remaining = (): number => 50 - this.submitted.length
    this.rpc = {
      hello: (protocol) => {
        if (protocol !== this.protocol) throw new HostError('protocol')
        return { protocol: this.protocol, ...this.hello }
      },
      sessions: (share) => [...this.sessions.values()].filter((s) => s.share === share).map((s) => ({ id: s.id, title: s.title, preview: null, lastActive: null })),
      open: session,
      older: () => ({ rows: [], hasOlder: false }),
      close: () => null,
      create: (share) => {
        const s = fakeOpened({ id: `new${this.nextSession++}`, share })
        this.sessions.set(s.id, s)
        return s
      },
      submit: (id, text, files, key) => {
        take(id, text, files, key, false)
        return { status: 'streaming', remaining: remaining() }
      },
      steer: (id, text, key) => {
        take(id, text, [], key, true)
        return { status: 'queued', remaining: remaining() }
      },
      interrupt: () => null,
      respond: (id, question, answer) => {
        session(id)
        this.answered.push({ session: id, question, answer })
        return null
      },
      mcpOffer: (share, servers) => {
        if (!parseOffer(servers)) throw new HostError('protocol') // as the real host answers one past the limits
        this.offers.push({ share, servers })
        return { tools: servers.reduce((n, x) => n + x.tools.length, 0) }
      },
      mcpResult: (call, outcome) => {
        this.results.push({ call, outcome })
        return null
      }
    }
  }

  static async start(): Promise<FakeHost> {
    const h = new FakeHost()
    await h.listen()
    return h
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  routes(route: string): number {
    return this.seen.filter((s) => s.route === route).length
  }

  invite(code = randomBytes(8).toString('hex')): string {
    this.codes.add(code)
    return makeInvite(this.url, code)
  }

  /** The owner's answer to everyone who waits. */
  answer(approve: boolean): void {
    for (const r of this.requests.values()) if (r.state === 'waiting') r.state = approve ? 'approved' : 'refused'
  }

  /** Suspends, expires, revokes, or lets in again; open sockets are closed as the real one does. */
  set(guest: FakeHost['guest']): void {
    this.guest = guest
    if (guest !== 'active') this.closeSockets(guest === 'revoked' ? GUEST_CLOSE.refused : GUEST_CLOSE.stopped)
  }

  closeSockets(code: number): void {
    for (const s of this.sockets) s.close(code)
  }

  push(p: GuestPush | unknown): void {
    for (const s of this.sockets) s.send(typeof p === 'string' ? p : JSON.stringify(p))
  }

  /** As a host's bot that calls a tool of the guest's: whatever it likes, as a modified host would. */
  mcpCall(share: string, call: GuestToolCall): void {
    this.push({ type: 'mcpCall', share, call } satisfies GuestPush)
  }

  mcpCancel(call: string): void {
    this.push({ type: 'mcpCancel', call } satisfies GuestPush)
  }

  /** The guest's answer to a call, once it came. */
  resultOf(call: string): GuestToolOutcome | undefined {
    return this.results.find((r) => r.call === call)?.outcome
  }

  /** On the port it had, if it had one. */
  async listen(): Promise<void> {
    const server = http.createServer((req, res) => void this.request(req, res).catch(() => res.destroy()))
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {})
      const route = `WS ${req.url}`
      this.seen.push({ route, authorization: req.headers.authorization ?? null, url: req.url ?? '', body: '' })
      const raw = this.raw.get(route)
      if (raw) return raw(req, this.responseOn(req, socket as never))
      if (req.url !== '/guest/events') return void socket.destroy()
      wss.handleUpgrade(req, socket, head, (ws) => this.socket(ws))
    })
    await new Promise<void>((r) => server.listen(this.port, '127.0.0.1', r))
    this.port = (server.address() as AddressInfo).port
    this.server = server
  }

  /** As if its Mac went away. */
  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    for (const s of this.sockets) s.terminate()
    this.sockets.clear()
    if (!server) return
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }

  private responseOn(req: http.IncomingMessage, socket: never): http.ServerResponse {
    const res = new http.ServerResponse(req)
    res.assignSocket(socket)
    return res
  }

  private gate(token: unknown): GateFailure['error'] | null {
    if (token !== this.token || this.guest === 'revoked') return 'refused'
    return this.guest === 'active' ? null : this.guest
  }

  private socket(ws: WebSocket): void {
    ws.on('error', () => {})
    ws.on('close', () => this.sockets.delete(ws))
    ws.once('message', (data) => {
      const first = JSON.parse(String(data)) as EventsAsk
      this.firsts.push(first)
      const no = this.gate(first.token)
      if (no) return ws.close(no === 'refused' ? GUEST_CLOSE.refused : GUEST_CLOSE.stopped)
      if (first.protocol !== this.protocol) return ws.close(GUEST_CLOSE.protocol)
      this.sockets.add(ws)
    })
  }

  private async request(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', this.url)
    const route = `${req.method} ${u.pathname}`
    const entry = { route, authorization: req.headers.authorization ?? null, url: req.url ?? '', body: '' }
    this.seen.push(entry)
    const raw = this.raw.get(route)
    if (raw) return raw(req, res)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    entry.body = body.toString('utf8')
    const json = (v: unknown): void => void res.writeHead(GUEST_STATUS.ok, { 'content-type': 'application/json' }).end(JSON.stringify(v))
    // A failed gate (and any failure of join and claim) is 401, 403 once the token was found good.
    const refuse = (error: GateFailure['error'] | 'notFound'): void => {
      const status = error === 'refused' ? GUEST_STATUS.refused : error === 'notFound' ? GUEST_STATUS.notFound : GUEST_STATUS.stopped
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error }))
    }
    if (route === 'POST /guest/join') {
      const { code, device } = JSON.parse(entry.body) as JoinAsk
      if (!this.codes.delete(code)) return refuse('refused')
      const request = randomBytes(8).toString('hex')
      const secret = randomBytes(16).toString('hex')
      this.requests.set(request, { secret, device, state: 'waiting' })
      return json({ request, secret, number: '012345' } satisfies JoinAnswer)
    }
    if (route === 'POST /guest/claim') {
      const { request, secret } = JSON.parse(entry.body) as ClaimAsk
      const r = this.requests.get(request)
      if (!r || r.secret !== secret || r.state === 'done') return refuse('refused')
      if (r.state === 'refused') return json({ state: 'refused' })
      if (r.state === 'waiting') return json({ state: 'waiting' })
      r.state = 'done'
      return json({ state: 'approved', token: this.token })
    }
    const no = this.gate(/^Bearer (.+)$/.exec(entry.authorization ?? '')?.[1])
    if (no) return refuse(no)
    const share = u.searchParams.get('share') ?? ''
    if (route === 'POST /guest/upload') {
      const name = `feltoltes/${u.searchParams.get('name')}`
      this.files.set(`${share}/${name}`, body)
      return json({ ok: true, value: { name } } satisfies GuestAnswer<UploadAnswer>)
    }
    if (route === 'GET /guest/download') {
      const file = this.files.get(`${share}/${u.searchParams.get('path')}`)
      if (!file) return refuse('notFound')
      return void res.writeHead(GUEST_STATUS.ok, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment' }).end(file)
    }
    const name = u.pathname.slice('/guest/rpc/'.length)
    if (!Object.hasOwn(this.rpc, name)) return refuse('refused')
    try {
      const value = await (this.rpc as unknown as Record<string, (...a: unknown[]) => unknown>)[name](...JSON.parse(entry.body).args)
      json({ ok: true, value })
    } catch (e) {
      if (e instanceof HostError) json({ ok: false, error: e.code })
      else throw e
    }
  }
}
