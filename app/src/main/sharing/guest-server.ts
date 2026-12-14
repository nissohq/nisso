import fs from 'node:fs'
import http from 'node:http'
import { finished } from 'node:stream'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Share } from '../../shared/sharing'
import {
  GUEST_CLOSE, GUEST_METHODS, GUEST_PROTOCOL, GUEST_STATUS, UPLOAD_LIMIT,
  type GateFailure, type GuestAnswer, type GuestErrorCode, type GuestFailure, type GuestPush, type GuestRpc, type GuestToolCall, type GuestToolOutcome,
  type UploadAnswer
} from '../../shared/sharing-protocol'
import { foreignRequest } from '../web-guard'
import { clientOf, complainer, GuestCalls, GuestError, type BotCard, type Caller, type GuestChat, type GuestToolsOffer } from './guest-calls'
import { markUpload, openFile, receive, saveUpload } from './guest-files'
import type { GuestSessions } from './guest-sessions'
import type { Guest, GuestBook } from './guests'
import type { SharingLog } from './log'
import type { ShareService } from './service'

// The only door through which a guest reaches this machine. `tailscale serve` puts it on the tailnet, and says in a
// header who is there; everything else that comes in is the guest's word, and is not believed.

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
  headersMs: 10_000,
  bodyMs: 30_000,
  /** A whole request, an upload of 25 MB over a slow line included. */
  requestMs: 10 * 60_000,
  /** An answer that nobody reads. */
  idleMs: 60_000,
  /** How long the rest of a body that is of no interest is still taken, so that the answer arrives. */
  drainMs: 5000,
  /** The same for who passed no gate. */
  refusedMs: 500,
  connections: 256,
  sockets: 4,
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
  joinMs: 5000,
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

export interface GuestServerOptions {
  port: number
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
  close(): Promise<void>
}

type GateError = GateFailure['error']
/** `off`: nobody may come in, and nobody is told that they may not. */
type Ask = { guest: Guest } | { error: GateError | 'off' }

const GATE_ERRORS: ReadonlySet<string> = new Set<GateError>(['refused', 'suspended', 'expired'])
const isGateError = (code: GuestErrorCode): code is GateError => GATE_ERRORS.has(code)
const methods: ReadonlySet<string> = new Set(GUEST_METHODS)
const isMethod = (name: string): name is keyof GuestRpc => methods.has(name)

interface Client {
  ws: WebSocket
  login: string
  token: string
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

/** How many there are, all and of each. */
class Counter {
  total = 0
  private readonly by = new Map<string, number>()

  keys(): IterableIterator<string> {
    return this.by.keys()
  }

  of(who: string): number {
    return this.by.get(who) ?? 0
  }

  /** Gives what takes it back; that works once. */
  add(who: string): () => void {
    this.total++
    this.by.set(who, this.of(who) + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      this.total--
      const left = this.of(who) - 1
      if (left > 0) this.by.set(who, left)
      else this.by.delete(who)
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
  const joins = new Counter()
  const strangers = new Counter()
  const outside = new Counter()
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

  /** The gates up to the guest's own rights. */
  const ask = (login: string | null, token: string): Ask => {
    if (isOff()) return { error: 'off' }
    if (login === null || token === '') return { error: 'refused' }
    try {
      return o.book.verify(login, token)
    } catch (e) {
      complain('a guest could not be checked', e)
      return { error: 'off' } // `refused` would make them throw their token away
    }
  }

  const isIn = (guest: string): boolean => {
    try {
      return !isOff() && o.book.guests().some((g) => g.id === guest && g.state === 'active')
    } catch {
      return false
    }
  }

  class Off extends Error {}

  const callerOf = (login: string | null, token: string): Caller => {
    const now = (): Guest => {
      const a = ask(login, token)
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
    if (code === 'refused') return refuse(res, drainMs)
    send(res, isGateError(code) ? GUEST_STATUS.stopped : otherwise, fail(code), drainMs)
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

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // No answer at all: a guest takes `refused` for the end of their access.
    if (isOff() || foreignRequest(req, false)) return void req.socket.destroy()
    const login = loginOf(req)
    const url = urlOf(req)
    const path = url?.pathname ?? ''
    if (req.method === 'POST' && (path === '/guest/join' || path === '/guest/claim')) {
      return isCrowded(res, login) ? void req.socket.destroy() : join(req, res, path, login)
    }

    const a = ask(login, bearerOf(req))
    if ('error' in a) {
      if (a.error === 'off' || isCrowded(res, login)) return void req.socket.destroy()
      return sendError(res, new GuestError(a.error), GUEST_STATUS.ok, limits.refusedMs)
    }
    const caller = callerOf(login, bearerOf(req))
    const route = `${req.method} ${path}`
    const method = /^POST \/guest\/rpc\/([a-z]+)$/i.exec(route)?.[1] ?? ''
    const otherwise = route === 'GET /guest/download' ? GUEST_STATUS.notFound : GUEST_STATUS.ok
    try {
      if (requests.of(a.guest.id) >= limits.requests) throw new GuestError('busy')
      // Until the answer is read: whoever does not read gets no more of them.
      finished(res, requests.add(a.guest.id))
      if (isMethod(method)) await rpc(req, res, caller, method)
      else if (route === 'POST /guest/upload') await upload(req, res, caller, url!.searchParams)
      else if (route === 'GET /guest/download') await download(req, res, caller, url!.searchParams)
      else throw new GuestError('refused')
    } catch (e) {
      if (e instanceof GuestError) noteError(a.guest.id, e.code)
      sendError(res, e, otherwise)
    } finally {
      keepView(a.guest.id)
    }
  }

  /** Whoever passes no gate does not get hold of all the connections. Counts this one, unless it is too many. */
  function isCrowded(res: http.ServerResponse, login: string | null): boolean {
    const who = login ?? ''
    if (outside.total >= limits.outside || outside.of(who) >= limits.outsideEach) return true
    finished(res, outside.add(who))
    return false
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
  function reply(res: http.ServerResponse, caller: Caller, value: unknown): void {
    const { id } = caller.guest
    const body: GuestAnswer<unknown> = { ok: true, value }
    const size = Buffer.byteLength(JSON.stringify(body))
    const waits = unread.get(id) ?? 0
    if (waits > 0 && waits + size > limits.answers) return void res.req.socket.destroy()
    unread.set(id, waits + size)
    const t: Transfer = { guest: id, check: caller.check, abort: () => res.req.socket.destroy() }
    transfers.add(t)
    finished(res, () => {
      transfers.delete(t)
      const left = unread.get(id)! - size
      if (left > 0) unread.set(id, left)
      else unread.delete(id)
    })
    send(res, GUEST_STATUS.ok, body)
  }

  async function join(req: http.IncomingMessage, res: http.ServerResponse, path: string, login: string | null): Promise<void> {
    if (login === null) return refuse(res, limits.refusedMs)
    // Not refused: that would end it for the guest.
    if (joins.total >= limits.joins || joins.of(login) >= limits.joinsEach) return void req.socket.destroy()
    const done = joins.add(login)
    try {
      const b = fieldsOf(await bodyOf(req, limits.joinBody, limits.joinMs))
      if (isOff()) return void req.socket.destroy()
      const [x, y] = path === '/guest/join' ? [b?.code, b?.device] : [b?.request, b?.secret]
      if (typeof x !== 'string' || typeof y !== 'string') return refuse(res)
      if (path === '/guest/join') {
        const answer = o.book.join(login, x, y)
        return answer ? send(res, GUEST_STATUS.ok, answer) : refuse(res)
      }
      const answer = o.book.claim(login, x, y)
      send(res, GUEST_STATUS.ok, answer) // before anything else: the token is given only once
      const a = answer.state === 'approved' ? ask(login, answer.token) : null
      if (a && 'guest' in a) o.log.add({ guest: a.guest.id, share: null, kind: 'join', detail: '' })
    } catch (e) {
      if (!req.destroyed) complain('joining failed', e)
      req.socket.destroy()
    } finally {
      done()
    }
  }

  async function rpc(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, method: keyof GuestRpc): Promise<void> {
    const big = method === 'mcpResult' && calls.waits(caller.guest.id)
    const text = await bodyOf(req, big ? limits.resultBody : limits.rpcBody, limits.bodyMs)
    caller.check() // a body may have taken its time
    if (text === null) throw new GuestError('tooBig')
    const args = fieldsOf(text)?.args
    if (!Array.isArray(args)) throw new GuestError('failed')
    const value = await calls.call(caller, method, args)
    caller.check()
    reply(res, caller, value)
  }

  async function upload(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, q: URLSearchParams): Promise<void> {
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
      fd = await transferred({ guest: id, check, abort: () => req.socket.destroy() }, () => receive(counted(), UPLOAD_LIMIT))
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
      reply(res, caller, { name } satisfies UploadAnswer)
    } finally {
      fs.closeSync(fd)
    }
  }

  async function download(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, q: URLSearchParams): Promise<void> {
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
    await transferred({ guest: caller.guest.id, check, abort: () => req.socket.destroy() }, () =>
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
      const a = ask(c.login, c.token)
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

  function end(c: Client, why: GateError | 'off' | 'dropped'): void {
    forget(c)
    const { refused, stopped } = GUEST_CLOSE
    shut(c.ws, why === 'refused' ? refused : why === 'suspended' || why === 'expired' ? stopped : CLOSE_AWAY)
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

  function accept(ws: WebSocket, login: string): void {
    const counted = strangers.add(login)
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
      noStranger()
      if (known) forget(known)
    })
    ws.on('pong', () => { if (known) known.alive = true })
    ws.once('message', (data) => {
      noStranger()
      if (ws.readyState !== ws.OPEN) return
      const said = fieldsOf(String(data))
      const token = typeof said?.token === 'string' ? said.token : ''
      const a = ask(login, token)
      if ('error' in a) {
        return shut(ws, a.error === 'off' ? CLOSE_AWAY : a.error === 'refused' ? GUEST_CLOSE.refused : GUEST_CLOSE.stopped)
      }
      if (said?.protocol !== GUEST_PROTOCOL) return shut(ws, GUEST_CLOSE.protocol)
      known = { ws, login, token, guest: a.guest.id, alive: true, waiting: [], taken: 0, takenAt: 0, beat: { taken: 0, waits: false }, seen: '' }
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

  function upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', ignore)
    // Too many is no reason to say `refused`, after which a guest would throw their token away.
    if (isOff() || foreignRequest(req, true)) return void socket.destroy()
    const login = loginOf(req)
    if (req.method !== 'GET' || urlOf(req)?.pathname !== '/guest/events' || login === null) {
      const body = JSON.stringify(fail('refused'))
      setTimeout(() => socket.destroy(), limits.graceMs).unref()
      socket.end(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)
      return
    }
    const most = isGuests(login) ? limits.strangers : Math.min(limits.strangers, limits.strangersElse)
    if (strangers.total >= most || strangers.of(login) >= limits.strangersEach) return void socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, login))
  }

  /** Whether a guest has this login; some sockets are kept for those. */
  function isGuests(login: string): boolean {
    try {
      return o.book.guests().some((g) => g.login === login)
    } catch {
      return false
    }
  }

  // Nobody says when someone's time is up.
  const watch = setInterval(() => {
    const now = Date.now()
    let expired = false
    for (const c of [...clients]) {
      const a = ask(c.login, c.token)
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
      const a = ask(c.login, c.token)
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
      const a = ask(c.login, c.token)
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
    const closed = new Promise<void>((done) => server.close(() => done()))
    for (const t of transfers) t.abort()
    const guests = new Set([...[...clients].map((c) => c.guest), ...views.keys(), ...requests.keys()])
    for (const c of clients) offline(c.guest)
    clients.clear()
    for (const timer of views.values()) clearTimeout(timer)
    for (const ws of wss.clients) shut(ws, CLOSE_AWAY)
    server.closeAllConnections() // whatever is still asked gets no answer
    for (const g of guests) o.chat.clientGone(clientOf(g))
    await closed
    for (const g of guests) o.onConnected?.(g)
  }

  // ----

  const server = http.createServer(
    { headersTimeout: limits.headersMs, requestTimeout: limits.requestMs, connectionsCheckingInterval: Math.min(5000, limits.headersMs) },
    (req, res) => {
      req.on('error', ignore)
      res.on('error', ignore)
      handle(req, res).catch((e) => sendError(res, e, GUEST_STATUS.ok))
    }
  )
  server.maxConnections = limits.connections
  server.on('upgrade', upgrade)

  return new Promise((resolve, reject) => {
    const onError = (e: Error): void => {
      void close().catch(ignore)
      reject(e)
    }
    server.once('error', onError)
    server.listen(o.port, HOST, () => {
      server.off('error', onError)
      server.on('error', (e) => complain('the server for guests', e))
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : o.port, connected, drop, close,
        turnKey: (share, session, turn) => (closing ? null : calls.turnKey(session, turn, share)),
        relay: (share, call, signal) => (closing ? Promise.resolve({ ok: false, reason: 'gone' }) : calls.relay(share, call, signal))
      })
    })
  })
}
