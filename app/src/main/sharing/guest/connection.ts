// One host this machine is joined to: asking for the token, then one socket that is kept open, and calls over HTTP.
// At a public door there is no token to keep: a key of this connection's own gets it a new one again and again.
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import WebSocket from 'ws'
import type { z } from 'zod'
import { keyIdOf, newMacDeviceKey } from '../../../core/auth/keys'
import type { SecretBox } from '../../../core/host'
import type { ConnectionState, ConnectionView } from '../../../shared/sharing-guest'
import { GUEST_CLOSE, GUEST_PROTOCOL, KEY_HEADER, UPLOAD_LIMIT, type DoorName, type ClaimAnswer, type ClaimAsk, type EventsAsk, type GuestBot, type GuestHello, type GuestPush, type GuestRpc, type JoinAsk } from '../../../shared/sharing-protocol'
import { CLAIM, JOIN, OK, PUSH, UPLOADED, VALUES } from './answers'
import type { Clock } from './clock'
import { failureOf, guestError, type Failure } from './errors'
import { KeyLogin } from './key-login'
import { ANSWER_LIMIT, download, isHostUrl, request, type RequestOptions } from './transport'

const BACKOFF_MS = [500, 1000, 2000, 5000, 10_000]
/** A connection that lives this long starts the backoff again. */
const STABLE_MS = 10_000
/** The host pings every 20 s; this long without any message means the link is dead. */
const WATCHDOG_MS = 45_000
const CONNECT_MS = 20_000
/** Between tries when the host said no, but not for good. */
const SLOW_MS = 60_000
const CLAIM_MS = 3000
const JOIN_TTL_MS = 24 * 60 * 60 * 1000
const REFRESH_MS = 1000
const RPC_MS = 20_000
const UPLOAD_MS = 5 * 60_000
const DOWNLOAD_IDLE_MS = 60_000
const DOWNLOAD_MS = 30 * 60_000
/** How long a call that may be repeated is, and how soon. */
const AGAIN_MS = 2 * 60_000
const AGAIN_PAUSE_MS = 1000
const SMALL_LIMIT = 64 << 10
const PUSH_LIMIT = 8 << 20
/** More than this in a minute is a flood. Several answers streaming at once, word by word, are some thousands. */
const FLOOD_MS = 60_000
const FLOOD_COUNT = 20_000
const FLOOD_BYTES = 64 << 20
const SEAL_MS = 30_000

/** As it is in `guest-connections.json`. What is secret is sealed, in base64. */
export interface StoredConnection {
  id: string
  url: string
  door: DoorName
  phase: 'joining' | 'joined' | 'ended'
  createdAt: number
  /** These three while joining, once the host has answered. */
  number: string | null
  request: string | null
  /** At a public door the invite's code, until the host has answered: it may be asked again, with the same key. */
  secret: string | null
  token: string | null
  /** Only at a public door: the private key, and its id. */
  key: string | null
  keyId: string | null
  hostName: string | null
  guestName: string | null
  expiresAt: number | null
  lastSeenAt: number | null
}

export interface ConnectionDeps {
  secretBox: SecretBox
  dev: boolean
  clock: Clock
  /** Its view changed. */
  changed(c: Connection): void
  /** What is to be kept changed. Must not throw. */
  save(c: Connection): void
  /** Whether what it gets now can be kept. */
  mayKeep(): boolean
  /** Of a live connection; never `changed` or `ping`. */
  push(c: Connection, p: GuestPush): void
}

type Sender = Pick<RequestOptions, 'url' | 'clock' | 'dev' | 'signal' | 'token' | 'key'>

function shaped<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v)
  if (!r.success) throw guestError('badAnswer')
  return r.data
}

const post = (o: Sender, path: string, body: unknown, limit = SMALL_LIMIT): Promise<unknown> =>
  request({ ...o, method: 'POST', path, body: JSON.stringify(body), limit, timeoutMs: RPC_MS })

/** Before the host is asked. */
export const newConnection = (url: string, now: number): StoredConnection => ({
  id: randomBytes(8).toString('hex'), url, door: 'tailnet', key: null, keyId: null, phase: 'joining', createdAt: now, number: null, request: null,
  secret: null, token: null, hostName: null, guestName: null, expiresAt: null, lastSeenAt: null
})

/** One of a public door, with a key of its own. Throws when that cannot be sealed. */
export function newKeyConnection(url: string, code: string, box: SecretBox, now: number): StoredConnection {
  const { publicKey, privateKey } = newMacDeviceKey()
  const seal = (s: string): string => box.seal(s).toString('base64')
  return { ...newConnection(url, now), door: 'public', key: seal(privateKey), keyId: keyIdOf(publicKey), secret: seal(code) }
}

/** What the host's owner sees of this machine. */
export const deviceName = (): string => os.hostname().replace(/\.local$/, '').slice(0, 100)

export class Connection {
  // Private to the language, so that no log or inspection shows them.
  #secret: string | null = null
  #token: string | null = null
  /** At a public door. */
  #login: KeyLogin | null = null
  /** The host wanted a new session, and got it, since it was last live. */
  #renewed = false
  #ws: WebSocket | null = null
  /** Grows with every new start; what belongs to an older one counts no more. */
  #run = 0
  #state: ConnectionState
  #bots: GuestBot[] = []
  #attempt = 0
  #liveSince = 0
  /** The host is being asked for a request, or for the token. */
  #asking = false
  #flood = { since: 0, count: 0, bytes: 0 }
  #refreshing = false
  #refreshAgain = false
  #closed = false
  #stopTimer = (): void => {}
  #stopWatchdog = (): void => {}
  #stopRefresh = (): void => {}
  #stopSeal = (): void => {}
  /** Called at every change of its state, and when it closes. */
  readonly #waiting = new Set<() => void>()
  readonly #gone = new AbortController()
  readonly #d: ConnectionDeps

  constructor(readonly stored: StoredConnection, d: ConnectionDeps) {
    this.#d = d
    this.#state = stored.phase === 'joining' ? 'joining' : 'connecting'
  }

  get id(): string {
    return this.stored.id
  }

  get state(): ConnectionState {
    return this.#state
  }

  view(): ConnectionView {
    const s = this.stored
    const number = this.#state === 'joining' ? s.number : null
    return { id: s.id, url: s.url, ...(s.door === 'public' ? { door: s.door } : {}), state: this.#state, hostName: s.hostName, guestName: s.guestName, number, expiresAt: s.expiresAt, bots: this.#bots, lastSeenAt: s.lastSeenAt }
  }

  /** At first, and to try at once: the owner asked, or the Mac woke. */
  start(): void {
    if (this.#closed || this.#asking) return
    const { door, phase, secret, token } = this.stored
    // Cut off before the host answered, or before the token could be sealed: nothing can come of it any more.
    const lost = door === 'tailnet' && (phase === 'joining' ? !secret && !this.#secret : phase === 'joined' && !token && !this.#token)
    if (lost) return this.#end()
    if (phase === 'ended' || !this.#unseal()) return this.#set('ended')
    if (phase === 'joining') {
      this.#set('joining')
      return void (door === 'public' ? this.#knock() : this.#claim())
    }
    this.#attempt = 0
    // Unreachable or suspended: so it stays until something else is known.
    if (this.#state === 'live' || this.#state === 'joining' || this.#state === 'ended') this.#set('connecting')
    this.#connect()
  }

  /** To try at once. A live one is asked for news, and stays as it is. */
  retry(): void {
    if (this.#state === 'live') this.#refresh()
    else this.start()
  }

  /** Uses up the invite. Then it asks for the token by itself. */
  async join(ask: JoinAsk): Promise<void> {
    this.#asking = true
    try {
      if (this.stored.door === 'public') await this.#askIn(ask)
      else {
        const a = shaped(JOIN, await post(this.#sender(), '/guest/join', ask))
        this.#secret = a.secret
        Object.assign(this.stored, { createdAt: this.#d.clock.now(), number: a.number, request: a.request })
      }
    } finally {
      this.#asking = false
    }
    if (this.#closed) throw guestError('unreachable')
    this.#keep()
    this.start()
  }

  /** For good: it was forgotten, or the app quits. */
  close(): void {
    this.#closed = true
    this.#stopSeal()
    this.#login?.close()
    this.#drop()
    this.#gone.abort()
    this.#tell()
  }

  /**
   * One method of the host's. Throws `guest.unreachable` when it is not known whether the host did it, and at once when
   * there is no connection.
   */
  call<M extends keyof GuestRpc>(method: M, ...args: Parameters<GuestRpc[M]>): Promise<ReturnType<GuestRpc[M]>> {
    // An offer the host refuses as malformed says nothing of the protocol: a hello again would only offer it again, and again.
    return this.#live(() => this.#rpc(method, ...args), method !== 'mcpOffer')
  }

  /**
   * Calls `ask` again when its answer was lost, until it gets one, for two minutes: only for what the host takes once,
   * however often it is asked.
   */
  async again<T>(ask: () => Promise<T>): Promise<T> {
    const until = this.#d.clock.now() + AGAIN_MS
    for (;;) {
      // Not live: then nothing is sent, and it fails at once.
      const asked = this.#state === 'live'
      try {
        return await ask()
      } catch (e) {
        if (!asked || failureOf(e) !== 'unreachable' || !(await this.#liveBefore(until))) throw e
      }
    }
  }

  /** What a lent bot may still be asked today. */
  setRemaining(share: string, remaining: number): void {
    const bots = this.#bots.map((b) => (b.share === share ? { ...b, remaining } : b))
    this.#bots = bots
    this.#d.changed(this)
  }

  /** The name under which the host took it. */
  async upload(share: string, name: string, bytes: Uint8Array): Promise<string> {
    if (bytes.byteLength > UPLOAD_LIMIT) throw guestError('tooBig')
    const path = `/guest/upload?${new URLSearchParams({ share, name })}`
    const o = { method: 'POST', path, type: 'application/octet-stream', body: bytes, limit: SMALL_LIMIT, timeoutMs: UPLOAD_MS }
    const answer = await this.#live(() => this.#let((to) => request({ ...to, ...o })))
    return shaped(UPLOADED, shaped(OK, answer).value).name
  }

  /** Saves a file of the lent folder as `target`. */
  download(share: string, path: string, target: string): Promise<void> {
    const query = new URLSearchParams({ share, path })
    return this.#live(() => this.#let((to) => download({ ...to, path: `/guest/download?${query}`, timeoutMs: DOWNLOAD_IDLE_MS, totalMs: DOWNLOAD_MS }, target)))
  }

  // ---- calls

  #sender(): Sender {
    return { url: this.stored.url, clock: this.#d.clock, dev: this.#d.dev, signal: this.#gone.signal, token: this.#token ?? undefined, key: this.stored.keyId ?? undefined }
  }

  /**
   * Asks what is behind the gates. At a public door one that says no does not mean it: the session may have ended, or the
   * host started again. So there is one more try, with a new session; how things stand is told when that is asked for.
   */
  async #let<T>(ask: (to: Sender) => Promise<T>): Promise<T> {
    const login = this.#login
    if (!login) return ask(this.#sender())
    const token = await login.token()
    try {
      return await ask({ ...this.#sender(), token })
    } catch (e) {
      const f = failureOf(e)
      if (f !== 'session' && f !== 'refused') throw e
      login.stale(token)
    }
    const again = await login.token()
    try {
      return await ask({ ...this.#sender(), token: again })
    } catch (e) {
      const f = failureOf(e)
      throw f === 'session' ? guestError('unreachable') : f === 'refused' ? guestError('failed') : e
    }
  }

  async #rpc<M extends keyof GuestRpc>(method: M, ...args: Parameters<GuestRpc[M]>): Promise<ReturnType<GuestRpc[M]>> {
    const { value } = shaped(OK, await this.#let((to) => post(to, `/guest/rpc/${method}`, { args }, ANSWER_LIMIT)))
    // Before its shape: another protocol may have another one.
    if (method === 'hello' && value && typeof value === 'object' && 'protocol' in value && value.protocol !== GUEST_PROTOCOL) throw guestError('protocol')
    return shaped(VALUES[method], value)
  }

  async #live<T>(ask: () => Promise<T>, protocolIsOld = true): Promise<T> {
    const s = this.#state
    if (s === 'suspended' || s === 'expired') throw guestError(s)
    if (s === 'ended') throw guestError('refused')
    if (s === 'tooOld') throw guestError('protocol')
    if (s === 'stranger') throw guestError('stranger')
    if (s !== 'live') throw guestError('unreachable')
    try {
      return await ask()
    } catch (e) {
      const f = failureOf(e)
      if (f === 'refused' || f === 'suspended' || f === 'expired' || f === 'stranger' || (f === 'protocol' && protocolIsOld)) this.#refresh()
      throw e
    }
  }

  /** After a pause, whether it is live, or becomes so in time. */
  #liveBefore(until: number): Promise<boolean> {
    return new Promise((resolve) => {
      let paused = true
      const stops: (() => void)[] = []
      const done = (v: boolean): void => {
        for (const stop of stops) stop()
        resolve(v)
      }
      const look = (): void => {
        if (this.#closed || (this.#state !== 'live' && this.#state !== 'connecting' && this.#state !== 'unreachable')) done(false)
        else if (!paused && this.#state === 'live') done(this.#d.clock.now() < until)
      }
      stops.push(
        this.#d.clock.after(AGAIN_PAUSE_MS, () => {
          paused = false
          look()
        }),
        this.#d.clock.after(Math.max(0, until - this.#d.clock.now()), () => done(false)),
        () => void this.#waiting.delete(look)
      )
      this.#waiting.add(look)
      look()
    })
  }

  #tell(): void {
    for (const look of [...this.#waiting]) look()
  }

  // ---- joining

  #unseal(): boolean {
    const { url, door, phase, secret, token, key, keyId, number } = this.stored
    if (!isHostUrl(url, this.#d.dev)) return false
    try {
      const open = (s: string | null): string | null => (s ? this.#d.secretBox.open(Buffer.from(s, 'base64')) : null)
      if (door === 'public') {
        const privateKey = this.#login ? null : open(key)
        if (privateKey && keyId) this.#login = new KeyLogin({ origin: url, privateKey, keyId, clock: this.#d.clock, send: (path, body) => post({ ...this.#sender(), token: undefined }, path, body) })
        if (phase === 'joining' && number === null) this.#secret ??= open(secret)
        return !!this.#login && (phase !== 'joining' || number !== null || !!this.#secret)
      }
      if (phase === 'joining') return !!(this.#secret ??= open(secret))
      return !!(this.#token ??= open(token))
    } catch {
      return false // not for good: it may open after the next start
    }
  }

  async #claim(): Promise<void> {
    this.#stopTimer()
    const { createdAt, request: id } = this.stored
    if (this.#d.clock.now() - createdAt >= JOIN_TTL_MS) return this.#end()
    let a: ClaimAnswer = { state: 'waiting' }
    // The token is given once: not now, if it could not be kept.
    if (this.#d.mayKeep()) {
      this.#asking = true
      try {
        a = shaped(CLAIM, await post(this.#sender(), '/guest/claim', { request: id ?? '', secret: this.#secret ?? '' } satisfies ClaimAsk))
      } catch (e) {
        if (failureOf(e) === 'refused') a = { state: 'refused' }
      }
      this.#asking = false
    }
    if (this.#closed) return
    if (a.state === 'refused') return this.#end()
    if (a.state === 'approved') return this.#joined(a.token)
    this.#stopTimer = this.#d.clock.after(CLAIM_MS, () => void this.#claim())
  }

  /** At a public door: uses up the invite, or asks again for what came of it. */
  async #askIn({ code, device }: JoinAsk): Promise<void> {
    if (!this.#unseal()) throw guestError('cannotStore')
    const number = await this.#login!.join(code, device)
    this.#secret = null
    Object.assign(this.stored, { createdAt: this.#d.clock.now(), number, secret: null })
  }

  /** At a public door: whether the owner has answered. They are in when the key gets a session. */
  async #knock(): Promise<void> {
    this.#stopTimer()
    if (this.#d.clock.now() - this.stored.createdAt >= JOIN_TTL_MS) return this.#end()
    let failure: Failure | null = null
    let isIn = false
    this.#asking = true
    try {
      if (this.stored.number === null) {
        // The app ended before the host's answer came.
        await this.#askIn({ code: this.#secret ?? '', device: deviceName() })
        if (!this.#closed) this.#keep()
      }
      isIn = (await this.#login!.ask()).state === 'in'
    } catch (e) {
      failure = failureOf(e)
    }
    this.#asking = false
    if (this.#closed) return
    if (failure === 'refused') return this.#end()
    if (isIn || failure === 'suspended' || failure === 'expired') return this.#joined(null)
    this.#stopTimer = this.#d.clock.after(failure === 'stranger' ? SLOW_MS : CLAIM_MS, () => void this.#knock())
  }

  #joined(token: string | null): void {
    this.#token = token
    this.#secret = null
    Object.assign(this.stored, { phase: 'joined', number: null, request: null, secret: null })
    this.#keep()
    this.start()
  }

  /** Seals what is secret, and saves. When it cannot be sealed, it lives in the memory, and is tried again. */
  #keep(): void {
    this.#stopSeal()
    const seal = (s: string | null): string | null => (s ? this.#d.secretBox.seal(s).toString('base64') : null)
    try {
      this.stored.secret ??= this.stored.phase === 'joining' ? seal(this.#secret) : null
      this.stored.token ??= seal(this.#token)
    } catch {
      this.#stopSeal = this.#d.clock.after(SEAL_MS, () => this.#keep())
    }
    this.#d.save(this)
    this.#d.changed(this)
  }

  // ---- the socket

  #connect(): void {
    this.#drop()
    const run = this.#run
    this.#flood = { since: this.#d.clock.now(), count: 0, bytes: 0 }
    if (!this.#login) return this.#open(run, this.#token ?? '')
    this.#login.token().then(
      (token) => {
        if (run === this.#run) this.#open(run, token)
      },
      (e) => {
        if (run === this.#run && !this.#judged(failureOf(e))) this.#again()
      }
    )
  }

  #open(run: number, token: string): void {
    const { url, keyId } = this.stored
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/guest/events`, {
      followRedirects: false, maxPayload: PUSH_LIMIT, perMessageDeflate: false, ...(keyId ? { headers: { [KEY_HEADER]: keyId } } : {})
    })
    this.#ws = ws
    this.#watch(CONNECT_MS)
    ws.on('open', () => {
      this.#watch(WATCHDOG_MS)
      ws.send(JSON.stringify({ token, protocol: GUEST_PROTOCOL } satisfies EventsAsk))
      void this.#hello(run, 'connect')
    })
    ws.on('ping', () => {
      if (!this.#flooded(0)) this.#watch(WATCHDOG_MS)
    })
    ws.on('message', (data, binary) => {
      if (this.#flooded((data as Buffer).length)) return
      this.#watch(WATCHDOG_MS)
      if (!binary) this.#message(String(data))
    })
    ws.on('error', () => {}) // `close` follows
    ws.on('close', (code) => this.#lost(code, token))
  }

  /** Counts a message of so many bytes; true when that was too much, and the socket is gone. */
  #flooded(bytes: number): boolean {
    const now = this.#d.clock.now()
    if (now - this.#flood.since >= FLOOD_MS) this.#flood = { since: now, count: 0, bytes: 0 }
    const { count, bytes: sum } = this.#flood
    Object.assign(this.#flood, { count: count + 1, bytes: sum + bytes })
    if (count < FLOOD_COUNT && sum + bytes <= FLOOD_BYTES) return false
    this.#again(false)
    return true
  }

  #message(text: string): void {
    let p: GuestPush
    try {
      p = PUSH.parse(JSON.parse(text))
    } catch {
      return
    }
    if (p.type === 'changed') this.#refresh()
    else if (p.type !== 'ping' && this.#state === 'live') this.#d.push(this, p)
  }

  #watch(ms: number): void {
    this.#stopWatchdog()
    this.#stopWatchdog = this.#d.clock.after(ms, () => (this.#state === 'live' ? this.start() : this.#again()))
  }

  #lost(code: number, token: string): void {
    this.#drop()
    if (code === GUEST_CLOSE.protocol) return this.#slow('tooOld')
    if (this.#login && (code === GUEST_CLOSE.session || code === GUEST_CLOSE.refused || code === GUEST_CLOSE.stopped)) {
      // At a public door that is said only to one who had been let in, and it is for good.
      if (code === GUEST_CLOSE.refused) return this.#state === 'live' ? this.#end() : this.#again()
      this.#login.stale(token)
      if (code === GUEST_CLOSE.session) {
        if (this.#renewed) return this.#again()
        this.#renewed = true // once at once, then as after any break
        if (this.#state === 'live') this.#set('connecting')
        return this.#connect()
      }
    }
    // Before a token is thrown away, and to tell suspended from expired: how do things stand?
    if (code === GUEST_CLOSE.refused || code === GUEST_CLOSE.stopped) {
      if (this.#state === 'live') this.#set('connecting')
      return void this.#hello(this.#run, code === GUEST_CLOSE.stopped ? 'stopped' : 'refused')
    }
    this.#again()
  }

  /** Asks the host how things stand, and does what follows. `why`: a new socket, what it was closed with, or news. */
  async #hello(run: number, why: 'connect' | 'refused' | 'stopped' | 'news'): Promise<void> {
    let hello: GuestHello | null = null
    let failure: Failure | null = null
    try {
      hello = await this.#rpc('hello', GUEST_PROTOCOL)
    } catch (e) {
      failure = failureOf(e)
    }
    if (run !== this.#run) return
    if (this.#judged(failure)) return
    if (hello) {
      this.#bots = hello.bots
      Object.assign(this.stored, { hostName: hello.hostName || new URL(this.stored.url).hostname, guestName: hello.guestName, expiresAt: hello.expiresAt })
    }
    if (why === 'news' || (why === 'connect' && hello)) {
      if (!hello) return // its socket will tell
      if (why === 'connect') {
        this.#liveSince = this.#d.clock.now()
        this.stored.lastSeenAt = this.#liveSince
        this.#renewed = false
        this.#set('live')
      }
      this.#d.save(this)
      this.#d.changed(this)
    } else if (why === 'stopped' && !hello) this.#slow('suspended')
    else this.#again()
  }

  /** Whether the host said how things stand; then what follows was done. */
  #judged(failure: Failure | null): boolean {
    if (failure === 'refused') this.#end()
    else if (failure === 'suspended' || failure === 'expired' || failure === 'stranger') this.#slow(failure)
    else if (failure === 'protocol') this.#slow('tooOld')
    else return false
    return true
  }

  /** Once a second at most. */
  #refresh(): void {
    if (this.#refreshing) return void (this.#refreshAgain = true)
    this.#refreshing = true
    const run = this.#run
    void this.#hello(run, 'news').finally(() => {
      if (run !== this.#run) return
      this.#stopRefresh = this.#d.clock.after(REFRESH_MS, () => {
        this.#refreshing = false
        if (!this.#refreshAgain) return
        this.#refreshAgain = false
        this.#refresh()
      })
    })
  }

  // ---- what becomes of it

  /** `fresh`: a connection that lasted starts the backoff again. */
  #again(fresh = true): void {
    // Nothing new is known: what the host said last still holds.
    const s = this.#state
    if (s === 'suspended' || s === 'expired' || s === 'tooOld' || s === 'stranger') return this.#slow(s)
    const wasLive = this.#state === 'live'
    this.#drop()
    if (fresh && wasLive && this.#d.clock.now() - this.#liveSince >= STABLE_MS) this.#attempt = 0
    // A break that is mended at once is not worth a word.
    this.#set(wasLive ? 'connecting' : 'unreachable')
    const ms = BACKOFF_MS[Math.min(this.#attempt++, BACKOFF_MS.length - 1)]
    this.#stopTimer = this.#d.clock.after(ms, () => this.#connect())
  }

  #slow(state: 'suspended' | 'expired' | 'tooOld' | 'stranger'): void {
    this.#drop()
    this.#set(state)
    this.#stopTimer = this.#d.clock.after(SLOW_MS, () => this.#connect())
  }

  #end(): void {
    this.#drop()
    this.#stopSeal()
    this.#token = null
    this.#secret = null
    this.#login?.close()
    this.#login = null
    Object.assign(this.stored, { phase: 'ended', number: null, request: null, secret: null, token: null, key: null })
    this.#d.save(this)
    this.#set('ended')
  }

  #set(state: ConnectionState): void {
    if (state === this.#state) return
    if (this.#state === 'live') {
      this.stored.lastSeenAt = this.#d.clock.now()
      this.#d.save(this)
    }
    this.#state = state
    this.#d.changed(this)
    this.#tell()
  }

  /** Ends the socket and the timers, and forgets what is under way. */
  #drop(): void {
    this.#run++
    this.#stopTimer()
    this.#stopWatchdog()
    this.#stopRefresh()
    this.#refreshing = this.#refreshAgain = false
    const ws = this.#ws
    this.#ws = null
    if (!ws) return
    ws.removeAllListeners()
    ws.on('error', () => {}) // of ending one that was not open yet
    ws.terminate()
  }
}
