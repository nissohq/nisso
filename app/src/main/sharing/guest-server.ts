import fs from 'node:fs'
import http from 'node:http'
import { finished } from 'node:stream'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Share } from '../../shared/sharing'
import {
  GUEST_CLOSE, GUEST_METHODS, GUEST_PROTOCOL, GUEST_STATUS, UPLOAD_LIMIT,
  type DoorName, type GateFailure, type GuestAnswer, type GuestErrorCode, type GuestFailure, type GuestPush, type GuestRpc, type GuestToolCall, type GuestToolOutcome,
  type UploadAnswer
} from '../../shared/sharing-protocol'
import { Counter, PUBLIC_LIMITS } from '../public-limits'
import { foreignRequest } from '../web-guard'
import { clientOf, complainer, GuestCalls, GuestError, type BotCard, type Caller, type GuestChat, type GuestToolsOffer } from './guest-calls'
import { markUpload, openFile, receive, saveUpload } from './guest-files'
import type { GuestSessions } from './guest-sessions'
import type { Guest, GuestBook, Verdict } from './guests'
import type { SharingLog } from './log'
import type { ShareService } from './service'

// The only doors through which a guest reaches this machine: one server with two listeners. `tailscale serve` puts the
// first on the tailnet, and says in a header who is there. Tailscale Funnel puts the second on the internet, where nobody
// says that: the guest proves it with a key (key-gate.ts). Which listener a request came in on decides how it is told who
// is there, never a header. Everything else that comes in is the guest's word, and is not believed.

const HOST = '127.0.0.1'
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOGIN_HEADER = 'tailscale-user-login'
/** Sharing was turned off, or the app quits. Not one of GUEST_CLOSE: the guest comes back. */
const CLOSE_AWAY = 1001
const CLOSE_POLICY = 1008

const DEFAULTS = {
  helloMs: 5000,
  heartbeatMs: 20_000,
  /** From a closing socket's end to its termination. */
  graceMs: 1000,
  /** How long what a guest has open stays so without a connection. */
  viewMs: 30_000,
  pushMs: 25,
  headersMs: PUBLIC_LIMITS.headersMs,
  bodyMs: 30_000,
  /** A whole request, an upload of 25 MB over a slow line included. */
  requestMs: 10 * 60_000,
  /** An answer that nobody reads. */
  idleMs: PUBLIC_LIMITS.idleMs,
  /** How long the rest of a body that is of no interest is still taken, so that the answer arrives. */
  drainMs: 5000,
  /** The same for who passed no gate. */
  refusedMs: 500,
  connections: 256,
  sockets: PUBLIC_LIMITS.sockets,
  /** Sockets that have not said who they are: all, those of one login, and those of logins that are no guest's. */
  strangers: 32,
  strangersEach: 4,
  strangersElse: 16,
  /** Requests at the same time that pass no gate: all, and those of one login. */
  outside: 128,
  outsideEach: 8,
  /** Requests of one guest at the same time, and how many of them may be files on their way. */
  requests: 8,
  files: 5,
  /** Requests of nobody yet, to join. */
  joins: 32,
  joinsEach: 4,
  joinMs: PUBLIC_LIMITS.strangerBodyMs,
  joinBody: 4 * 1024,
  rpcBody: 1024 * 1024,
  /** An answer of a guest's tool, from a guest with a call waiting: GUEST_MCP_LIMITS.result characters, as JSON. */
  resultBody: 8 * 1024 * 1024,
  /** What may wait to be sent on a socket. */
  buffered: 16 * 1024 * 1024,
  /** How much of what one guest asked for may wait to be sent. */
  answers: 64 * 1024 * 1024,
  /** What one guest may upload in a day. */
  uploads: 2 * 1024 * 1024 * 1024,
  uploadFiles: 1000,
  /** A socket that reads nothing of what waits for it. */
  stuckMs: 45_000,
  /** How often it is looked at whether someone's time is up. */
  watchMs: 5000
}

/** What a door's own route says: an answer, the plain `refused`, or nothing at all. `then`: once it was sent. */
export type GateAnswer = { status: number; body: unknown; then?(): void } | 'refused' | 'cut'
/** `pass` tells whether they may still come in, and is asked again as long as something of theirs goes on. */
export type Entry = { pass: () => Verdict } | { error: GateFailure['error'] }

/** How one listener tells who is there. */
export interface Gate {
  /** By what the limits count whoever is not in yet. Null: it cannot be told, and they are refused. */
  who(req: http.IncomingMessage): string | null
  /** Whether that is a guest's: some places are kept for those. */
  isGuests(who: string): boolean
  /** How many requests at once may be under way of those that are no guest's: that pass no gate, and to join. */
  quota?: { outside: number; joins: number }
  /** What only this door answers, to a POST. */
  routes: Readonly<Record<string, (who: string, body: Record<string, unknown> | null, req: http.IncomingMessage) => GateAnswer>>
  /** The answer to `GET /guest/ping`, where there is one. */
  ping?(req: http.IncomingMessage): GateAnswer
  enter(who: string | null, token: string): Entry
}

export interface GuestServerOptions {
  port: number
  /** The second listener, on the port given when it is opened. */
  publicGate?: Gate
  book: Pick<GuestBook, 'isOn' | 'join' | 'claim' | 'verify' | 'guests' | 'onChange' | 'expire'>
  shares: Pick<ShareService, 'list' | 'get' | 'onChange'>
  chat: GuestChat
  sessions: GuestSessions
  log: Pick<SharingLog, 'add'>
  /** What this machine is called. */
  hostName(): string
  /** How a bot of the owner's is shown. */
  bot(profile: string): Promise<BotCard>
  /** A guest came or went. */
  onConnected?(guest: string): void
  /** Where the guests' own tools are offered; without it a guest's offer is refused as `notReady`. */
  tools?: GuestToolsOffer
  /** The engine's mark of the profile holds the session; null: it cannot be read. */
  marked?(profile: string, session: string): boolean | null
  /** The engine's id of the conversation's turn, as nisso_jail recorded it last, and whether it ended; throws when it cannot be
   * read. */
  turnOf?(profile: string, session: string): { turn: string; ended: boolean } | null
  now?(): number
  limits?: Partial<typeof DEFAULTS>
}

export interface GuestServer {
  port: number
  /** Whether this guest has a socket. */
  connected(guest: string): boolean
  /** Ends this guest's sockets and transfers. */
  drop(guest: string): void
  /** The guest's key of the message that started this running turn of a conversation of the share, or null. */
  turnKey(share: string, session: string, turn: string): string | null
  /** A call of the guest's tool, to the guest of the share and back. */
  relay(share: string, call: GuestToolCall, signal: AbortSignal): Promise<GuestToolOutcome>
  /** Listens for the public door too; gives the port. */
  openPublic(port: number): Promise<number>
  /** Ends that, and what came in there. The other door does not notice. */
  closePublic(): Promise<void>
  close(): Promise<void>
}

/** One listener, and who has not got past its gate. */
interface Door {
  name: DoorName
  gate: Gate
  server: http.Server
  /** Settles when it listens, or cannot. */
  opening: Promise<unknown>
  closing: Promise<void> | null
  sockets: Set<WebSocket>
  joins: Counter
  strangers: Counter
  outside: Counter
}

type GateError = GateFailure['error']
/** `off`: nobody may come in, and nobody is told that they may not. */
type Ask = { guest: Guest } | { error: GateError | 'off' }
/** Whether they may come in now. */
type Pass = () => Ask

const GATE_ERRORS: ReadonlySet<string> = new Set<GateError>(['refused', 'suspended', 'expired', 'session', 'stranger'])
const isGateError = (code: GuestErrorCode): code is GateError => GATE_ERRORS.has(code)
const methods: ReadonlySet<string> = new Set(GUEST_METHODS)
const isMethod = (name: string): name is keyof GuestRpc => methods.has(name)

interface Client {
  ws: WebSocket
  door: Door
  pass: Pass
  guest: string
  alive: boolean
  /** Since when each message waits to be sent. */
  waiting: number[]
  /** How much the other end had taken when that last grew, and when it did. */
  taken: number
  takenAt: number
  /** At the last heartbeat: what it had taken, and whether more waited. */
  beat: { taken: number; waits: boolean }
  /** What the guest was last told of their shares. */
  seen: string
}

/** What goes on over more than a moment, and ends with the right to it. */
interface Transfer {
  guest: string
  door: Door
  check(): void
  abort(): void
}

/** The bytes that the other end took, or that are on their way there. A message is taken only piece by piece, of which
 * neither `ws` nor the stream tells anything, only the handle. */
function takenBy(ws: WebSocket): number {
  const { _handle: h } = ((ws as unknown as { _socket?: unknown })._socket ?? {}) as { _handle?: { bytesWritten?: number; writeQueueSize?: number } | null }
  return (h?.bytesWritten ?? 0) - (h?.writeQueueSize ?? 0) || 0
}

/** Who tailscale says it is. Null when it does not, or when someone else may have said it. */
export function loginOf(req: Pick<http.IncomingMessage, 'rawHeaders'> & { socket: { remoteAddress?: string } }): string | null {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return null
  const said = req.rawHeaders.filter((_, i, all) => i % 2 === 1 && all[i - 1].toLowerCase() === LOGIN_HEADER)
  return said.length === 1 && said[0].trim() !== '' ? said[0].trim() : null
}

function bearerOf(req: http.IncomingMessage): string {
  return /^Bearer (\S{1,512})$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
}

function urlOf(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '', 'http://guest.invalid')
  } catch {
    return null
  }
}

/** Null when it is none. */
function fieldsOf(text: string | null): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text ?? '')
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const fail = <E extends GuestErrorCode>(error: E): GuestFailure<E> => ({ ok: false, error })

/** Everything that is sent from here may be cut off by the other end at any time. */
const ignore = (): void => undefined

/** The door on the tailnet: Tailscale says who it is, and a token, given once, that it is the machine that was let in. */
function loginGate(o: Pick<GuestServerOptions, 'book' | 'log'>): Gate {
  const enter = (login: string | null, token: string): Entry =>
    login === null || token === '' ? { error: 'refused' } : { pass: () => o.book.verify(login, token) }
  return {
    who: loginOf,
    isGuests: (login) => o.book.guests().some((g) => g.login === login),
    enter,
    routes: {
      '/guest/join': (login, b) => {
        if (typeof b?.code !== 'string' || typeof b.device !== 'string') return 'refused'
        const body = o.book.join(login, b.code, b.device)
        return body ? { status: GUEST_STATUS.ok, body } : 'refused'
      },
      '/guest/claim': (login, b) => {
        if (typeof b?.request !== 'string' || typeof b.secret !== 'string') return 'refused'
        const body = o.book.claim(login, b.request, b.secret)
        return {
          status: GUEST_STATUS.ok, body,
          then: () => {
            const a = body.state === 'approved' ? o.book.verify(login, body.token) : null
            if (a && 'guest' in a) o.log.add({ guest: a.guest.id, share: null, kind: 'join', detail: '' })
          }
        }
      }
    }
  }
}

export function startGuestServer(o: GuestServerOptions): Promise<GuestServer> {
  const limits = { ...DEFAULTS, ...o.limits }
  const clients = new Set<Client>()
  const transfers = new Set<Transfer>()
  const requests = new Counter()
  const files = new Counter()
  const views = new Map<string, ReturnType<typeof setTimeout>>()
  /** The bytes of the answers that each guest has not read. */
  const unread = new Map<string, number>()
  let publicDoor: Door | null = null
  /** How often it was closed: what began to open before that must not stay open. */
  let closes = 0
  const complain = complainer(o.now)
  let closing: Promise<void> | null = null

  // ---- the gates

  const isOff = (): boolean => {
    if (closing) return true
    try {
      return !o.book.isOn()
    } catch {
      return true // it cannot be told
    }
  }

  /** Through the gate of this door, with this token. Whoever got through is judged by `pass` alone from then on. */
  const enter = (door: Door, who: string | null, token: string): { pass: Pass; now: Ask } => {
    let entry: Entry | null = null
    const pass = (): Ask => {
      if (isOff() || door.closing) return { error: 'off' }
      try {
        entry ??= door.gate.enter(who, token)
        return 'pass' in entry ? entry.pass() : entry
      } catch (e) {
        complain('a guest could not be checked', e)
        return { error: 'off' } // `refused` would make them throw their token away
      }
    }
    return { pass, now: pass() }
  }

  const isIn = (guest: string): boolean => {
    try {
      return !isOff() && o.book.guests().some((g) => g.id === guest && g.state === 'active')
    } catch {
      return false
    }
  }

  class Off extends Error {}

  const callerOf = (pass: Pass): Caller => {
    const now = (): Guest => {
      const a = pass()
      if ('guest' in a) return a.guest
      throw a.error === 'off' ? new Off('off') : new GuestError(a.error)
    }
    return { guest: now(), check: () => void now() }
  }

  const calls = new GuestCalls({
    shares: o.shares, chat: o.chat, sessions: o.sessions, log: o.log,
    hostName: () => o.hostName(), bot: (p) => o.bot(p), isIn, now: o.now,
    push: (share, push) => enqueue({ share, push }), tell: (guest, push) => enqueue({ guest, push }), complain,
    tools: o.tools, marked: o.marked, turnOf: o.turnOf
  })

  // ---- answers

  function send(res: http.ServerResponse, status: number, body: unknown, drainMs = limits.drainMs): void {
    if (res.destroyed || res.headersSent) return
    const data = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
    })
    const { req } = res
    res.setTimeout(limits.idleMs, () => req.socket.destroy())
    if (req.complete) return void res.end(data)
    // The answer goes out at once, but its end, which may close the connection, only with the end of the body:
    // a connection that is closed on someone who still sends may lose them the answer.
    res.write(data)
    const timer = setTimeout(() => req.socket.destroy(), drainMs)
    timer.unref()
    finished(req, () => {
      clearTimeout(timer)
      res.end()
    })
    req.resume()
  }

  const refuse = (res: http.ServerResponse, drainMs?: number): void => send(res, GUEST_STATUS.refused, fail('refused'), drainMs)

  /** `otherwise`: the status of an error past the gates. */
  function sendError(res: http.ServerResponse, e: unknown, otherwise: number, drainMs?: number): void {
    if (e instanceof Off) return void res.req.socket.destroy()
    const code: GuestErrorCode = e instanceof GuestError ? e.code : 'failed'
    if (!(e instanceof GuestError) && !res.req.destroyed) complain('a request of a guest failed', e)
    const isStopped = code === 'suspended' || code === 'expired'
    send(res, isStopped ? GUEST_STATUS.stopped : isGateError(code) ? GUEST_STATUS.refused : otherwise, fail(code), drainMs)
  }

  /** At most one row a minute for each guest and kind: one that hammers does not fill the log. */
  const noted = new Map<string, number>()
  function note(guest: string, kind: 'refused' | 'limit', detail: string): void {
    const at = (o.now ?? Date.now)()
    const id = `${guest} ${kind}`
    if (at - (noted.get(id) ?? -Infinity) < 60_000) return
    noted.set(id, at)
    o.log.add({ guest, share: null, kind, detail })
  }

  async function bodyOf(req: http.IncomingMessage, limit: number, ms: number): Promise<string | null> {
    const timer = setTimeout(() => req.socket.destroy(), ms)
    timer.unref()
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > limit) return null
        chunks.push(chunk)
      }
      return Buffer.concat(chunks).toString('utf8')
    } finally {
      clearTimeout(timer)
    }
  }

  // ---- requests

  async function handle(door: Door, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // No answer at all: a guest takes `refused` for the end of their access.
    if (isOff() || door.closing || foreignRequest(req, false)) return void req.socket.destroy()
    const who = whoOf(door, req)
    const url = urlOf(req)
    const path = url?.pathname ?? ''
    const own = req.method === 'POST' && Object.hasOwn(door.gate.routes, path) ? door.gate.routes[path] : null
    if (own) return isCrowded(door, res, who) ? void req.socket.destroy() : join(door, req, res, own, who)
    if (door.gate.ping && req.method === 'GET' && path === '/guest/ping') {
      return isCrowded(door, res, who) ? void req.socket.destroy() : answer(res, door.gate.ping(req), limits.refusedMs)
    }

    const { pass, now: a } = enter(door, who, bearerOf(req))
    if ('error' in a) {
      if (a.error === 'off' || isCrowded(door, res, who)) return void req.socket.destroy()
      return sendError(res, new GuestError(a.error), GUEST_STATUS.ok, limits.refusedMs)
    }
    const caller = callerOf(pass)
    const route = `${req.method} ${path}`
    const method = /^POST \/guest\/rpc\/([a-z]+)$/i.exec(route)?.[1] ?? ''
    const otherwise = route === 'GET /guest/download' ? GUEST_STATUS.notFound : GUEST_STATUS.ok
    try {
      if (requests.of(a.guest.id) >= limits.requests) throw new GuestError('busy')
      // Until the answer is read: whoever does not read gets no more of them.
      finished(res, requests.add(a.guest.id))
      if (isMethod(method)) await rpc(door, req, res, caller, method)
      else if (route === 'POST /guest/upload') await upload(door, req, res, caller, url!.searchParams)
      else if (route === 'GET /guest/download') await download(door, req, res, caller, url!.searchParams)
      else throw new GuestError('refused')
    } catch (e) {
      if (e instanceof GuestError) noteError(a.guest.id, e.code)
      sendError(res, e, otherwise)
    } finally {
      keepView(a.guest.id)
    }
  }

  /** Whoever passes no gate does not get hold of all the connections. Counts this one, unless it is too many. */
  function isCrowded({ gate, outside }: Door, res: http.ServerResponse, name: string | null): boolean {
    const who = name ?? ''
    if (outside.total >= mostFor(gate, who, 'outside') || outside.of(who) >= limits.outsideEach) return true
    finished(res, outside.add(who))
    return false
  }

  /** Some places are kept for guests, where the gate says so. */
  function mostFor(gate: Gate, who: string, what: 'outside' | 'joins'): number {
    return gate.quota && !isGuests(gate, who) ? Math.min(limits[what], gate.quota[what]) : limits[what]
  }

  function whoOf(door: Door, req: http.IncomingMessage): string | null {
    try {
      return door.gate.who(req)
    } catch {
      return null
    }
  }

  function answer(res: http.ServerResponse, a: GateAnswer, drainMs?: number): void {
    if (a === 'cut') return void res.req.socket.destroy()
    if (a === 'refused') return refuse(res, drainMs)
    send(res, a.status, a.body, drainMs) // before anything else: a token is given only once
    a.then?.()
  }

  /** The guest's calls need not wait for their files. */
  function countFile(guest: string, res: http.ServerResponse): void {
    if (files.of(guest) >= limits.files) throw new GuestError('busy')
    finished(res, files.add(guest))
  }

  function noteError(guest: string, code: GuestErrorCode): void {
    if (code === 'limit') note(guest, 'limit', '')
    else if (isGateError(code) || code === 'badText' || code === 'notFound') note(guest, 'refused', code)
  }

  /** What a guest asked for. It is cut off when their access ends. */
  function reply(door: Door, res: http.ServerResponse, caller: Caller, value: unknown): void {
    const { id } = caller.guest
    const body: GuestAnswer<unknown> = { ok: true, value }
    const size = Buffer.byteLength(JSON.stringify(body))
    const waits = unread.get(id) ?? 0
    if (waits > 0 && waits + size > limits.answers) return void res.req.socket.destroy()
    unread.set(id, waits + size)
    const t: Transfer = { guest: id, door, check: caller.check, abort: () => res.req.socket.destroy() }
    transfers.add(t)
    finished(res, () => {
      transfers.delete(t)
      const left = unread.get(id)! - size
      if (left > 0) unread.set(id, left)
      else unread.delete(id)
    })
    send(res, GUEST_STATUS.ok, body)
  }

  async function join(door: Door, req: http.IncomingMessage, res: http.ServerResponse, route: Gate['routes'][string], who: string | null): Promise<void> {
    if (who === null) return refuse(res, limits.refusedMs)
    // Not refused: that would end it for the guest.
    if (door.joins.total >= mostFor(door.gate, who, 'joins') || door.joins.of(who) >= limits.joinsEach) return void req.socket.destroy()
    const done = door.joins.add(who)
    try {
      const b = fieldsOf(await bodyOf(req, limits.joinBody, limits.joinMs))
      if (isOff() || door.closing) return void req.socket.destroy()
      answer(res, route(who, b, req))
    } catch (e) {
      if (!req.destroyed) complain('joining failed', e)
      req.socket.destroy()
    } finally {
      done()
    }
  }

  async function rpc(door: Door, req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, method: keyof GuestRpc): Promise<void> {
    const big = method === 'mcpResult' && calls.waits(caller.guest.id)
    const text = await bodyOf(req, big ? limits.resultBody : limits.rpcBody, limits.bodyMs)
    caller.check() // a body may have taken its time
    if (text === null) throw new GuestError('tooBig')
    const args = fieldsOf(text)?.args
    if (!Array.isArray(args)) throw new GuestError('failed')
    const value = await calls.call(caller, method, args)
    caller.check()
    reply(door, res, caller, value)
  }

  async function upload(door: Door, req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, q: URLSearchParams): Promise<void> {
    const folder = calls.folder(caller.guest.id, q.get('share'), true)
    /** Throws unless it is as it was. */
    const check = (): void => {
      caller.check()
      if (calls.folder(caller.guest.id, q.get('share'), true) !== folder) throw new GuestError('notReady')
    }
    const announced = Number(req.headers['content-length']) || 0
    if (announced > UPLOAD_LIMIT) throw new GuestError('tooBig')
    const { id } = caller.guest
    const used = o.sessions.uploaded(id)
    if (used.files >= limits.uploadFiles || used.bytes + announced > limits.uploads) throw new GuestError('limit')
    countFile(id, res)
    let size = 0
    async function* counted(): AsyncGenerator<Buffer> {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length
        yield chunk
      }
    }
    let fd: number | null = null
    try {
      fd = await transferred({ guest: id, door, check, abort: () => req.socket.destroy() }, () => receive(counted(), UPLOAD_LIMIT))
    } finally {
      // What was sent counts, also when nothing comes of it.
      try {
        o.sessions.upload(id, size)
      } catch (e) {
        if (fd !== null) fs.closeSync(fd)
        throw e
      }
    }
    if (fd === null) throw new GuestError('tooBig')
    try {
      check() // and nothing is waited for until it is saved
      const now = o.sessions.uploaded(id)
      if (now.bytes > limits.uploads || now.files > limits.uploadFiles) throw new GuestError('limit')
      const name = saveUpload(folder, fd, q.get('name') ?? '')
      if (name === null) throw new GuestError('notFound')
      await markUpload(folder, name).catch((e) => complain('an upload could not be marked', e))
      caller.check()
      reply(door, res, caller, { name } satisfies UploadAnswer)
    } finally {
      fs.closeSync(fd)
    }
  }

  async function download(door: Door, req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, q: URLSearchParams): Promise<void> {
    const folder = calls.folder(caller.guest.id, q.get('share'), false)
    const check = (): void => {
      caller.check()
      if (calls.folder(caller.guest.id, q.get('share'), false) !== folder) throw new GuestError('notReady')
    }
    countFile(caller.guest.id, res)
    const file = openFile(folder, q.get('path') ?? '')
    if (!file) throw new GuestError('notFound')
    const name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    res.writeHead(GUEST_STATUS.ok, {
      'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Content-Disposition': `attachment; filename*=UTF-8''${name}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
    })
    res.setTimeout(limits.idleMs, () => req.socket.destroy())
    // Not more than was announced, should it grow.
    const body = file.size > 0 ? fs.createReadStream('', { fd: file.fd, start: 0, end: file.size - 1 }) : null
    await transferred({ guest: caller.guest.id, door, check, abort: () => req.socket.destroy() }, () =>
      new Promise<void>((done) => {
        finished(res, () => {
          if (body) body.destroy()
          else fs.close(file.fd, ignore)
          done()
        })
        if (!body) return void res.end()
        body.on('error', () => req.socket.destroy())
        // Cut short meanwhile: what was announced cannot be kept.
        body.on('end', () => { if (body.bytesRead < file.size) req.socket.destroy() })
        body.pipe(res)
      })
    )
  }

  async function transferred<T>(t: Transfer, run: () => Promise<T>): Promise<T> {
    transfers.add(t)
    try {
      return await run()
    } finally {
      transfers.delete(t)
    }
  }

  // ---- what the guests are told

  /** `share`: to the guest of it; `guest`: to that guest; neither: to all. */
  let outbox: { share?: string; guest?: string; push: GuestPush }[] = []
  /** Something about the shares or the guests changed. */
  let changed = false
  let pushTimer: ReturnType<typeof setTimeout> | null = null

  function later(): void {
    pushTimer ??= setTimeout(flush, limits.pushMs)
  }

  function enqueue(item: (typeof outbox)[number]): void {
    if (clients.size === 0) return
    outbox.push(item)
    later()
  }

  /** What a guest is shown of their shares, so that they are told when it changes, and of nothing else that does. */
  const summary = (guest: Guest, shares: Share[]): string =>
    JSON.stringify([guest.name, guest.expiresAt, ...shares.map(({ id, sourceProfile, state, memory, folder, terminal, webSearch, mcp, guestMcp, dailyLimit, promptRevision }) =>
      [id, sourceProfile, state === 'ready', memory, folder, terminal, webSearch, mcp, guestMcp, dailyLimit, promptRevision])])

  function flush(): void {
    pushTimer = null
    const items = outbox
    const anew = changed
    outbox = []
    changed = false
    let shares: Share[]
    try {
      shares = o.shares.list()
    } catch (e) {
      complain('nothing can be sent', e)
      return
    }
    for (const c of [...clients]) {
      const a = c.pass()
      if ('error' in a) {
        end(c, a.error)
        continue
      }
      const theirs = shares.filter((s) => s.guestId === c.guest && s.state !== 'ending')
      for (const { share, guest, push } of items) {
        if (guest !== undefined ? guest === c.guest : share === undefined || theirs.some((s) => s.id === share)) tell(c, push)
      }
      const seen = anew ? summary(a.guest, theirs) : c.seen
      if (seen === c.seen) continue
      c.seen = seen
      tell(c, { type: 'changed' })
    }
  }

  function tell(c: Client, push: GuestPush): void {
    if (c.ws.readyState !== c.ws.OPEN) return
    if (c.ws.bufferedAmount > limits.buffered) return void c.ws.terminate()
    c.waiting.push(Date.now())
    c.ws.send(JSON.stringify(push), () => void c.waiting.shift())
  }

  // ---- sockets

  const connected = (guest: string): boolean => [...clients].some((c) => c.guest === guest)

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024, perMessageDeflate: false })

  function shut(ws: WebSocket, code: number): void {
    ws.close(code)
    const timer = setTimeout(() => ws.terminate(), limits.graceMs)
    timer.unref()
    ws.once('close', () => clearTimeout(timer))
  }

  function closeOf(why: GateError | 'off' | 'dropped'): number {
    if (why === 'off' || why === 'dropped') return CLOSE_AWAY
    return why === 'refused' ? GUEST_CLOSE.refused : why === 'suspended' || why === 'expired' ? GUEST_CLOSE.stopped : GUEST_CLOSE.session
  }

  function end(c: Client, why: GateError | 'off' | 'dropped'): void {
    forget(c)
    shut(c.ws, closeOf(why))
  }

  function forget(c: Client): void {
    if (!clients.delete(c)) return
    keepView(c.guest)
    if (connected(c.guest)) return
    offline(c.guest)
    o.onConnected?.(c.guest)
  }

  /** What the guest offered goes with their last socket, and what waits for them ends. */
  function offline(guest: string): void {
    try {
      calls.offline(guest)
    } catch (e) {
      complain("a guest's tools could not be withdrawn", e)
    }
  }

  /** Closes what the guest looks at, unless they have a connection, or get one soon. */
  function keepView(guest: string): void {
    clearTimeout(views.get(guest))
    views.delete(guest)
    if (connected(guest) || closing) return
    const timer = setTimeout(() => {
      views.delete(guest)
      if (connected(guest)) return
      calls.gone(guest)
      o.chat.clientGone(clientOf(guest))
    }, limits.viewMs)
    timer.unref()
    views.set(guest, timer)
  }

  function accept(door: Door, ws: WebSocket, who: string): void {
    const counted = door.strangers.add(who)
    door.sockets.add(ws)
    let known: Client | null = null
    const noStranger = (): void => {
      clearTimeout(timer)
      counted()
    }
    // Not `refused`, after which the guest would throw their token away.
    const timer = setTimeout(() => shut(ws, CLOSE_POLICY), limits.helloMs)
    timer.unref()
    ws.on('error', ignore)
    ws.on('close', () => {
      door.sockets.delete(ws)
      noStranger()
      if (known) forget(known)
    })
    ws.on('pong', () => { if (known) known.alive = true })
    ws.once('message', (data) => {
      noStranger()
      if (ws.readyState !== ws.OPEN) return
      const said = fieldsOf(String(data))
      const token = typeof said?.token === 'string' ? said.token : ''
      const { pass, now: a } = enter(door, who, token)
      if ('error' in a) return shut(ws, closeOf(a.error))
      if (said?.protocol !== GUEST_PROTOCOL) return shut(ws, GUEST_CLOSE.protocol)
      known = { ws, door, pass, guest: a.guest.id, alive: true, waiting: [], taken: 0, takenAt: 0, beat: { taken: 0, waits: false }, seen: '' }
      welcome(known, a.guest)
    })
  }

  function welcome(c: Client, guest: Guest): void {
    try {
      c.seen = summary(guest, calls.sharesOf(c.guest))
    } catch {
      // they are told with the next change
    }
    const theirs = [...clients].filter((x) => x.guest === c.guest)
    // The oldest goes: it may well be one whose other end is long gone.
    for (const old of theirs.slice(0, Math.max(0, theirs.length + 1 - limits.sockets))) {
      clients.delete(old)
      shut(old.ws, CLOSE_POLICY)
    }
    clients.add(c)
    keepView(c.guest)
    if (theirs.length === 0) o.onConnected?.(c.guest)
    tell(c, { type: 'ping' })
  }

  function upgrade(door: Door, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', ignore)
    // Too many is no reason to say `refused`, after which a guest would throw their token away.
    if (isOff() || door.closing || foreignRequest(req, true)) return void socket.destroy()
    const who = whoOf(door, req)
    if (req.method !== 'GET' || urlOf(req)?.pathname !== '/guest/events' || who === null) {
      const body = JSON.stringify(fail('refused'))
      setTimeout(() => socket.destroy(), limits.graceMs).unref()
      socket.end(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)
      return
    }
    const { strangers } = door
    const most = isGuests(door.gate, who) ? limits.strangers : Math.min(limits.strangers, limits.strangersElse)
    if (strangers.total >= most || strangers.of(who) >= limits.strangersEach) return void socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => accept(door, ws, who))
  }

  function isGuests(gate: Gate, who: string): boolean {
    try {
      return gate.isGuests(who)
    } catch {
      return false
    }
  }

  // Nobody says when someone's time is up.
  const watch = setInterval(() => {
    const now = Date.now()
    let expired = false
    for (const c of [...clients]) {
      const a = c.pass()
      if ('error' in a) {
        if (a.error === 'expired') expired = true
        end(c, a.error)
        continue
      }
      const taken = takenBy(c.ws)
      if (taken > c.taken) c.takenAt = now
      c.taken = taken
      if (now - Math.max(c.waiting[0] ?? now, c.takenAt) > limits.stuckMs) c.ws.terminate()
    }
    checkTransfers()
    if (expired) void o.book.expire().catch(ignore) // what still runs for them
  }, limits.watchMs)
  watch.unref()

  const heartbeat = setInterval(() => {
    for (const c of [...clients]) {
      const now = { taken: takenBy(c.ws), waits: c.waiting.length > 0 }
      // A ping gets behind what waits: while something does, or did until a moment ago, what counts is whether that is
      // taken, and how long nothing was is for `watch` to look at.
      const reads = now.waits || (c.beat.waits && now.taken > c.beat.taken)
      if (!c.alive && !reads) {
        c.ws.terminate()
        continue
      }
      c.beat = now
      c.alive = false
      c.ws.ping(ignore)
    }
    enqueue({ push: { type: 'ping' } })
  }, limits.heartbeatMs)
  heartbeat.unref()

  // ---- what ends

  /** Drops whatever is not allowed any more. */
  function review(): void {
    if (closing) return
    let isOn: boolean | null = null
    try {
      isOn = o.book.isOn()
    } catch {
      // whether it is on cannot be told, only that nobody may come in now
    }
    if (isOn === false) return void close()
    for (const c of [...clients]) {
      const a = c.pass()
      if ('error' in a) end(c, a.error)
    }
    checkTransfers()
    try {
      calls.review()
    } catch (e) {
      complain("the guests' tools could not be looked at", e)
    }
    changed = true
    if (clients.size > 0) later()
  }

  function checkTransfers(): void {
    for (const t of [...transfers]) {
      try {
        t.check()
      } catch {
        t.abort()
      }
    }
  }

  function drop(guest: string): void {
    for (const c of [...clients]) {
      if (c.guest !== guest) continue
      const a = c.pass()
      end(c, 'error' in a ? a.error : 'dropped')
    }
    for (const t of [...transfers]) if (t.guest === guest) t.abort()
  }

  const unsubscribe = [
    o.book.onChange(review),
    o.shares.onChange((id) => {
      review()
      try {
        if (o.shares.get(id) === null) o.sessions.forget(id)
      } catch (e) {
        complain('an ended share is still remembered', e)
      }
    })
  ]

  function close(): Promise<void> {
    closing ??= closeNow()
    return closing
  }

  async function closeNow(): Promise<void> {
    for (const off of unsubscribe) off()
    clearInterval(heartbeat)
    clearInterval(watch)
    if (pushTimer) clearTimeout(pushTimer)
    calls.close()
    try {
      o.sessions.flush()
    } catch (e) {
      complain('what was sent could not be stored', e)
    }
    const doors = [tailnetDoor, ...(publicDoor ? [publicDoor] : [])]
    const closed = Promise.all(doors.map(stopListening))
    for (const t of transfers) t.abort()
    const guests = new Set([...[...clients].map((c) => c.guest), ...views.keys(), ...requests.keys()])
    for (const c of clients) offline(c.guest)
    clients.clear()
    for (const timer of views.values()) clearTimeout(timer)
    for (const ws of wss.clients) shut(ws, CLOSE_AWAY)
    for (const { server } of doors) server.closeAllConnections() // whatever is still asked gets no answer
    for (const g of guests) o.chat.clientGone(clientOf(g))
    await closed
    for (const g of guests) o.onConnected?.(g)
  }

  // ---- the listeners

  function doorOf(name: DoorName, gate: Gate): Door {
    const server = http.createServer(
      { headersTimeout: limits.headersMs, requestTimeout: limits.requestMs, connectionsCheckingInterval: Math.min(5000, limits.headersMs) },
      (req, res) => {
        req.on('error', ignore)
        res.on('error', ignore)
        handle(door, req, res).catch((e) => sendError(res, e, GUEST_STATUS.ok))
      }
    )
    const door: Door = { name, gate, server, opening: Promise.resolve(), closing: null, sockets: new Set(), joins: new Counter(), strangers: new Counter(), outside: new Counter() }
    server.maxConnections = limits.connections
    server.on('upgrade', (req, socket, head) => upgrade(door, req, socket, head))
    return door
  }

  function listen({ server }: Door, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, HOST, () => {
        server.off('error', reject)
        server.on('error', (e) => complain('the server for guests', e))
        const address = server.address()
        resolve(typeof address === 'object' && address ? address.port : port)
      })
    })
  }

  /** A `close` before the server listens ends that too, but tells nobody who waits for it. */
  async function stopListening({ server, opening }: Door): Promise<void> {
    if (!server.listening) await opening.catch(ignore)
    await new Promise<void>((done) => server.close(() => done()))
  }

  async function openPublic(port: number): Promise<number> {
    if (!o.publicGate) throw new Error('There is no gate for the public door')
    const before = closes
    while (publicDoor?.closing) await publicDoor.closing
    if (closing) throw new Error('The server for guests is closed')
    if (closes !== before) throw new Error('The public door was closed while it opened')
    if (publicDoor) throw new Error('The public door is open')
    const door = (publicDoor = doorOf('public', o.publicGate))
    const opening = listen(door, port)
    door.opening = opening
    let at: number
    try {
      at = await opening
    } catch (e) {
      if (publicDoor === door) publicDoor = null
      throw e
    }
    const ended = door.closing ?? closing
    if (ended) {
      await ended
      throw new Error('The public door was closed while it opened')
    }
    return at
  }

  async function closePublic(): Promise<void> {
    closes++
    const door = publicDoor
    if (!door) return
    door.closing ??= (async () => {
      const closed = stopListening(door)
      for (const t of [...transfers]) if (t.door === door) t.abort()
      for (const c of [...clients]) if (c.door === door) end(c, 'off')
      for (const ws of door.sockets) shut(ws, CLOSE_AWAY)
      door.server.closeAllConnections()
      await closed
      if (publicDoor === door) publicDoor = null
    })()
    await door.closing
  }

  const tailnetDoor = doorOf('tailnet', loginGate(o))

  return listen(tailnetDoor, o.port).then(
    (port) => ({
      port, connected, drop, close, openPublic, closePublic,
      turnKey: (share, session, turn) => (closing ? null : calls.turnKey(session, turn, share)),
      relay: (share, call, signal) => (closing ? Promise.resolve({ ok: false, reason: 'gone' }) : calls.relay(share, call, signal))
    }),
    (e) => {
      void close().catch(ignore)
      throw e
    }
  )
}
