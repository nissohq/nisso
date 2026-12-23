// The phone's implementation of `window.nisso`: HTTP for requests, one WebSocket for pushes. A copy of this file is part of
// the iPhone app: nothing of the browser's own in here.
import { encodeError } from '../i18n/errors'
import type { NissoApi } from '../ipc'
import { isPushWhen, type PushSubscriptionData, type PushWhen, type PushWhenState } from '../mobile'
import { AuthRefusedError, type DeviceAuth } from './device-auth'
import { createUploader, NoAnswerError, type UploadAnswer, type UploadSource } from './upload'
import { transcribeLimitMs } from '../dictation'
import { DESK_PUSH_CHANNELS, DESK_RPCS, DESK_SLOW_MS, LOCAL_ONLY_PUSH, PUSH_CHANNELS, REMOTE_POLICY, SLOW_RPCS, SLOW_RPC_TIMEOUT_MS, decodeArgs, encodeArgs, filesLimitMs } from '../remote'

const TOKEN_KEY = 'nisso.mobile.token'
const BACKOFF_MS = [500, 1000, 2000, 5000, 10000]
const CLOSE_UNAUTHORIZED = 4401
const WS_OPEN = 1
const DENIED = encodeError('mobile.macOnly')
const FORBIDDEN = encodeError('mobile.forbidden')
const OFFLINE = encodeError('mobile.macOffline')
/** A call that got no answer in time: the machine (the Mac, or the VPS in its view) may be busy, not away. */
const LATE = encodeError('mobile.noAnswer')
/** The Mac sends an app-level ping every 20 s; this long without any message means the link is dead. */
const WATCHDOG_MS = 45_000
const RPC_TIMEOUT_MS = 20_000

/** Where the long-lived token is: the page's localStorage. */
export type TokenStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export interface BridgeClientOpts {
  base: string
  /** None where `auth` is always given. */
  storage?: TokenStore | null
  /** The calls that this device answers itself. */
  client: {
    openExternal(url: string): Promise<void>
    copyText(text: string): Promise<void>
    /** How a picked file is read here, piece by piece; without it none can be sent. */
    readFile?(file: File): UploadSource
  }
  fetch?: typeof fetch
  WebSocket?: typeof WebSocket
  onUnauthorized: () => void
  /** What this device keeps of the machine's data (document drafts): wiped when it is unpaired, or its pairing is refused. */
  forgetLocal?: () => void
  /**
   * Spec https pairing §8.4: on a public address the device's own key and short sessions instead of the
   * long-lived token. Absent where the token flow stays (`usesDeviceKeys`).
   */
  auth?: DeviceAuth | null
  /** Without `auth`: asked once the token is refused and gone, as only that may have kept this page from a key. */
  authAfter?: () => DeviceAuth | null
  /** The Mac app's own view of a VPS: the machine takes more from it (`DESK_RPCS`). */
  desk?: boolean
  /** Overrides for tests. */
  watchdogMs?: number
  rpcTimeoutMs?: number
  uploadTimeoutMs?: number
}

export interface BridgeClient {
  api: NissoApi
  pair(code: string, name: string, kind?: 'phone' | 'view'): Promise<void>
  /** "Unpair this phone" (§6.5): this device removes itself; available only with a device key. */
  unpair?(): Promise<void>
  paired(): boolean
  setVisible(v: boolean): void
  /** The Mac's VAPID public key (base64url). */
  pushKey(): Promise<string>
  pushSubscribe(sub: PushSubscriptionData): Promise<void>
  pushUnsubscribe(): Promise<void>
  /** Sends a test push to this device only. */
  pushTest(): Promise<void>
  /** When this phone is told; null from a machine that does not know the choice yet. */
  pushWhen(): Promise<PushWhenState | null>
  setPushWhen(when: PushWhen): Promise<PushWhenState>
  /** Calls `cb` with the current state at once, then on every change. */
  onLink(cb: (s: 'up' | 'down') => void): () => void
}

const TIMED_OUT = Symbol('timed out')

/** An abort signal that fires after `ms`, or with `outer`, plus a promise that rejects with TIMED_OUT at the same time. */
function deadline(ms: number, outer?: AbortSignal): { signal: AbortSignal; timedOut: Promise<never>; done: () => void } {
  const ctrl = new AbortController()
  let fail: (e: unknown) => void = () => {}
  const timedOut = new Promise<never>((_, reject) => (fail = reject))
  timedOut.catch(() => {})
  const end = (): void => {
    fail(TIMED_OUT)
    ctrl.abort()
  }
  const t = setTimeout(end, ms)
  if (outer?.aborted) end()
  else outer?.addEventListener('abort', end)
  return {
    signal: ctrl.signal,
    timedOut,
    done: () => {
      clearTimeout(t)
      outer?.removeEventListener('abort', end)
    }
  }
}

/** The abort usually ends a hung request on its own; the race covers fetch implementations that ignore the signal. */
const raceDeadline = <T>(p: Promise<T>, timedOut: Promise<never>): Promise<T> => Promise.race([p, timedOut])

function tokenIn(storage: TokenStore | null): string | null {
  try {
    return storage?.getItem(TOKEN_KEY) ?? null
  } catch {
    return null
  }
}

/** Whether this phone was paired here without a key. */
export const hasToken = (storage: TokenStore | null): boolean => !!tokenIn(storage)

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

export function createBridgeClient(o: BridgeClientOpts): BridgeClient {
  const base = o.base.replace(/\/+$/, '')
  let auth = o.auth ?? null
  const doFetch: typeof fetch = o.fetch ?? ((...a) => globalThis.fetch(...a))
  const WS = o.WebSocket ?? globalThis.WebSocket
  const wsUrl = base.replace(/^http/, 'ws') + '/api/events'

  const subs = new Map<string, Set<(...a: unknown[]) => void>>()
  const linkCbs = new Set<(s: 'up' | 'down') => void>()
  let ws: WebSocket | null = null
  let visible = true
  let wasHidden = false
  let attempt = 0
  let connecting = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let link: 'up' | 'down' = 'down'
  let watchdog: ReturnType<typeof setTimeout> | null = null
  const watchdogMs = o.watchdogMs ?? WATCHDOG_MS
  const rpcTimeoutMs = o.rpcTimeoutMs ?? RPC_TIMEOUT_MS
  const uploadTimeoutMs = o.uploadTimeoutMs ?? SLOW_RPC_TIMEOUT_MS

  const getToken = (): string | null => tokenIn(o.storage ?? null)
  const setToken = (t: string): void => {
    try {
      o.storage?.setItem(TOKEN_KEY, t)
    } catch {
      /* no storage */
    }
  }

  const isPaired = (): boolean => (auth ? auth.paired() : !!getToken())
  /** The bearer for a call; null = not paired (or the key was refused: revoked). Throws OFFLINE. */
  async function bearer(): Promise<string | null> {
    if (!auth) return getToken()
    if (!auth.paired()) return null
    try {
      return await auth.token()
    } catch (e) {
      if (e instanceof AuthRefusedError) return null
      throw new NoAnswerError(OFFLINE)
    }
  }

  function unauthorized(): void {
    void auth?.forget()
    try {
      o.forgetLocal?.()
    } catch {
      /* nothing kept */
    }
    try {
      o.storage?.removeItem(TOKEN_KEY)
    } catch {
      /* no storage */
    }
    auth ??= o.authAfter?.() ?? null
    stopWs()
    o.onUnauthorized()
  }

  function setLink(s: 'up' | 'down'): void {
    if (link === s) return
    link = s
    for (const cb of [...linkCbs]) cb(s)
  }

  function clearWatchdog(): void {
    if (watchdog) clearTimeout(watchdog)
    watchdog = null
  }

  /** (Re)arms the dead-link timer for `sock`: silence for `watchdogMs` drops it and reconnects. */
  function armWatchdog(sock: WebSocket): void {
    clearWatchdog()
    watchdog = setTimeout(() => {
      watchdog = null
      if (ws !== sock) return
      stopWs()
      attempt = 0
      connect()
    }, watchdogMs)
  }

  function stopWs(): void {
    connecting++
    if (timer) clearTimeout(timer)
    timer = null
    clearWatchdog()
    const w = ws
    ws = null
    if (w) {
      w.onclose = null
      w.onmessage = null
      w.onopen = null
      w.onerror = null
      try {
        w.close()
      } catch {
        /* already closed */
      }
    }
    setLink('down')
  }

  function connect(): void {
    if (ws || !isPaired()) return
    if (timer) clearTimeout(timer)
    timer = null
    if (!auth) return open(getToken())
    // The session first (a round trip); only the newest connect may open a socket.
    const mine = ++connecting
    bearer().then(
      (token) => {
        if (mine !== connecting || ws) return
        if (token === null) return unauthorized()
        open(token)
      },
      () => {
        if (mine === connecting && !ws) retry()
      }
    )
  }

  function retry(): void {
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
    attempt++
    if (timer) clearTimeout(timer)
    timer = setTimeout(connect, delay)
  }

  function open(token: string | null): void {
    const sock = new WS(wsUrl)
    ws = sock
    let sent = token
    // Also covers a connect that hangs before onopen.
    armWatchdog(sock)
    sock.onopen = () => {
      attempt = 0
      armWatchdog(sock)
      sock.send(JSON.stringify({ type: 'hello', token, visible }))
    }
    sock.onmessage = (e) => {
      if (ws !== sock) return
      // Any message, the app-level ping included, proves the Mac is there.
      armWatchdog(sock)
      // 'up' only once the Mac answers the hello: from then on this socket holds the phone's chat claims, so
      // screens that reopen their session on 'up' cannot be undone by a late close of the previous socket.
      setLink('up')
      let m: { type?: unknown; channel?: unknown; args?: unknown }
      try {
        m = JSON.parse(String(e.data))
      } catch {
        return
      }
      if (m.type === 'ping' && auth) {
        // The server ends a socket whose session ran out: say the renewed one (made at 80 % of its life) on this socket,
        // so the chats it holds go on.
        auth.token().then(
          (fresh) => {
            if (ws !== sock || fresh === sent) return
            sent = fresh
            sock.send(JSON.stringify({ type: 'hello', token: fresh, visible }))
          },
          () => {
            /* the next request or the closed socket tells */
          }
        )
        return
      }
      if (typeof m.channel !== 'string' || !Array.isArray(m.args)) return
      const set = subs.get(m.channel)
      if (!set) return
      const args = decodeArgs(m.args) as unknown[]
      for (const cb of [...set]) cb(...args)
    }
    sock.onclose = (e) => {
      if (ws !== sock) return
      ws = null
      clearWatchdog()
      setLink('down')
      if (e.code === CLOSE_UNAUTHORIZED) {
        if (!auth) return unauthorized()
        // A restarted VPS forgot the session, or this device was revoked: a new session tells which.
        auth.invalidate()
      }
      retry()
    }
    sock.onerror = () => {
      /* onclose follows */
    }
  }

  /** One authenticated call to the Mac: token, timeout, 401 handling. Shared by rpc, the push routes and the files, whose pieces go as they are. */
  async function request(
    method: string,
    path: string,
    payload: unknown,
    timeoutMs: number,
    /** The error when `timeoutMs` passes. */
    late = LATE,
    more: { signal?: AbortSignal; keepalive?: boolean } = {},
    again = false
  ): Promise<{ res: Response; body: { ok?: boolean; value?: unknown; error?: string; publicKey?: string } | null }> {
    const token = await bearer()
    if (!token) {
      unauthorized()
      throw new Error(encodeError('mobile.notPaired'))
    }
    const { signal, timedOut, done } = deadline(timeoutMs, more.signal)
    const isRaw = payload instanceof Uint8Array || (typeof Blob !== 'undefined' && payload instanceof Blob)
    let res: Response
    let body: { ok?: boolean; value?: unknown; error?: string; publicKey?: string } | null = null
    try {
      try {
        res = await raceDeadline(
          doFetch(`${base}${path}`, {
            method,
            headers: {
              ...(payload === undefined ? {} : { 'Content-Type': isRaw ? 'application/octet-stream' : 'application/json' }),
              Authorization: `Bearer ${token}`
            },
            ...(payload === undefined ? {} : { body: isRaw ? (payload as RequestInit['body']) : JSON.stringify(payload) }),
            ...(more.keepalive ? { keepalive: true } : {}),
            signal
          }),
          timedOut
        )
      } catch (e) {
        throw new NoAnswerError(e === TIMED_OUT ? late : OFFLINE)
      }
      if (res.status === 401) {
        if (auth && !again) {
          // §6.4: one refresh on a 401; a refused key unpairs (in `bearer`), a second 401 only reports.
          auth.invalidate()
          return await request(method, path, payload, timeoutMs, late, more, true)
        }
        if (!auth) unauthorized()
        throw new Error(encodeError('mobile.noPermissionShort'))
      }
      try {
        body = await raceDeadline<any>(res.json(), timedOut)
      } catch (e) {
        if (e === TIMED_OUT) throw new NoAnswerError(late)
        /* not JSON */
      }
    } finally {
      done()
    }
    return { res, body }
  }

  /** An answer without its text. That of a 413 may get lost: the machine says it while the request is still on its way. */
  const statusText = (status: number): string => (status === 413 ? encodeError('mobile.tooLarge') : encodeError('mobile.httpError', { status }))

  async function rpc(name: string, args: unknown[]): Promise<unknown> {
    const path = `/api/rpc/${name}`
    const payload = { args: encodeArgs(args) }
    const { res, body } =
      name === 'dictationTranscribe'
        ? await request('POST', path, payload, transcribeLimitMs((args[0] as Uint8Array).byteLength), encodeError('dictation.tooSlow'))
        : await request('POST', path, payload, filesLimitMs(name, args) ?? (o.desk ? DESK_SLOW_MS[name] : undefined) ?? (SLOW_RPCS.has(name) ? uploadTimeoutMs : rpcTimeoutMs))
    const message = typeof body?.error === 'string' && body.error ? body.error : null
    if (res.status === 403) throw new Error(message ?? FORBIDDEN)
    if (message && (!res.ok || body?.ok === false)) throw new Error(message)
    if (!res.ok || !body || typeof body.ok !== 'boolean') throw new Error(statusText(res.status))
    if (!body.ok) throw new Error(encodeError('mobile.genericError'))
    return decodeArgs(body.value)
  }

  /** A push route: `{ok:false,error}` and non-2xx responses reject with the Mac's message. */
  async function pushCall(method: string, path: string, payload?: unknown): Promise<{ publicKey?: string }> {
    return pushAnswer(await request(method, path, payload, rpcTimeoutMs))
  }

  function pushAnswer({ res, body }: Awaited<ReturnType<typeof request>>): { publicKey?: string } {
    const message = typeof body?.error === 'string' && body.error ? body.error : null
    if (res.status === 403) throw new Error(message ?? FORBIDDEN)
    if (message && (!res.ok || body?.ok === false)) throw new Error(message)
    if (!res.ok || !body) throw new Error(statusText(res.status))
    if (body.ok === false) throw new Error(encodeError('mobile.genericError'))
    return body
  }

  /** Only the choices that this page has words for; null when the answer is none. */
  function whenState(v: unknown): PushWhenState | null {
    const { when, choices } = v as { when?: unknown; choices?: unknown }
    return isPushWhen(when) && Array.isArray(choices) ? { when, choices: choices.filter(isPushWhen) } : null
  }

  /**
   * chatOpen/chatClose of one session reach the Mac in the order they were made. A remount sends close (old
   * view) then open (new view); if the open overtook the close, the stale close would cancel the fresh claim
   * (the Mac counts views per device).
   */
  const sessionQueues = new Map<string, Promise<unknown>>()
  function inSessionOrder<T>(id: string, call: () => Promise<T>): Promise<T> {
    const prev = sessionQueues.get(id) ?? Promise.resolve()
    const p = prev.then(call, call)
    const tail = p.catch(() => {})
    sessionQueues.set(id, tail)
    void tail.then(() => {
      if (sessionQueues.get(id) === tail) sessionQueues.delete(id)
    })
    return p
  }

  function subscribe(channel: string, cb: (...a: unknown[]) => void): () => void {
    let set = subs.get(channel)
    if (!set) subs.set(channel, (set = new Set()))
    set.add(cb)
    connect()
    return () => void set!.delete(cb)
  }

  const uploader = createUploader({
    call: async (method, path, payload, { timeoutMs = rpcTimeoutMs, signal }) => {
      // Told also by a page that is being closed.
      const { res, body } = await request(method, path, payload, timeoutMs, OFFLINE, { signal, keepalive: method === 'DELETE' })
      return { status: res.status, body: body as UploadAnswer['body'] }
    },
    paired: isPaired,
    statusText
  })

  const clientMethods: Record<string, (...a: any[]) => unknown> = {
    openExternal: (url: string) => o.client.openExternal(url),
    copyText: (text: string) => o.client.copyText(text),
    chatUploadFile: ((file, profile, how) => {
      if (!o.client.readFile) return Promise.reject(new Error(DENIED))
      const src = o.client.readFile(file)
      return uploader.send(src, how, (bytes) => rpc('chatUpload', [bytes, src.name, profile]) as ReturnType<NissoApi['chatUpload']>)
    }) satisfies NissoApi['chatUploadFile'],
    chatForgetFile: (path: string) => uploader.forget(path)
  }

  const api = new Proxy({} as Record<string, unknown>, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined
      if (own(PUSH_CHANNELS, prop)) return (cb: (...a: unknown[]) => void) => subscribe(PUSH_CHANNELS[prop], cb)
      if (o.desk && own(DESK_PUSH_CHANNELS, prop)) return (cb: (...a: unknown[]) => void) => subscribe(DESK_PUSH_CHANNELS[prop], cb)
      if (LOCAL_ONLY_PUSH.includes(prop)) return () => () => {}
      if (!own(REMOTE_POLICY, prop)) return undefined
      if (o.desk && DESK_RPCS.has(prop)) return (...args: unknown[]) => rpc(prop, args)
      switch (REMOTE_POLICY[prop]) {
        // This page does not know what machine it talks to: the machine refuses it where it has a screen.
        case 'headless':
        case 'remote':
          if (prop === 'chatOpen' || prop === 'chatClose') return (...args: unknown[]) => inSessionOrder(String(args[0]), () => rpc(prop, args))
          return (...args: unknown[]) => rpc(prop, args)
        case 'client':
          return clientMethods[prop]
        default:
          return () => Promise.reject(new Error(DENIED))
      }
    },
    has: (_t, prop) => typeof prop === 'string' && (own(PUSH_CHANNELS, prop) || LOCAL_ONLY_PUSH.includes(prop) || own(REMOTE_POLICY, prop))
  }) as unknown as NissoApi

  return {
    api,
    async pair(code, name, kind = 'phone') {
      if (auth) {
        await auth.pair(code, name, kind)
        stopWs()
        attempt = 0
        connect()
        return
      }
      const { signal, timedOut, done } = deadline(rpcTimeoutMs)
      let res: Response
      let body: { token?: string; error?: string } | null = null
      try {
        try {
          res = await raceDeadline(
            doFetch(`${base}/api/pair`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code, name }),
              signal
            }),
            timedOut
          )
        } catch {
          throw new Error(OFFLINE)
        }
        try {
          body = await raceDeadline<any>(res.json(), timedOut)
        } catch (e) {
          if (e === TIMED_OUT) throw new Error(OFFLINE)
          /* not JSON */
        }
      } finally {
        done()
      }
      if (!res.ok || !body?.token) throw new Error(body?.error ?? OFFLINE)
      setToken(body.token)
      stopWs()
      attempt = 0
      connect()
    },
    paired: isPaired,
    get unpair() {
      const keys = auth
      if (!keys) return undefined
      return async () => {
        const id = keys.deviceId()
        if (id) await pushCall('POST', '/api/auth/devices/revoke', { id })
        unauthorized()
      }
    },
    async pushKey() {
      const b = await pushCall('GET', '/api/push/key')
      if (typeof b.publicKey !== 'string' || !b.publicKey) throw new Error(encodeError('mobile.genericError'))
      return b.publicKey
    },
    async pushSubscribe(sub) {
      await pushCall('PUT', '/api/push/subscription', sub)
    },
    async pushUnsubscribe() {
      await pushCall('DELETE', '/api/push/subscription')
    },
    async pushTest() {
      await pushCall('POST', '/api/push/test', {})
    },
    async pushWhen() {
      const r = await request('GET', '/api/push/when', undefined, rpcTimeoutMs)
      return r.res.status === 404 ? null : whenState(pushAnswer(r))
    },
    async setPushWhen(when) {
      const s = whenState(await pushCall('PUT', '/api/push/when', { when }))
      if (!s) throw new Error(encodeError('mobile.genericError'))
      return s
    },
    setVisible(v) {
      visible = v
      if (!v) wasHidden = true
      // The Mac app's own view keeps its socket and chats while another window covers it.
      if (v && wasHidden && !o.desk) {
        // After an iOS resume the socket may look open but be dead: always start fresh (new hello, new snapshots).
        wasHidden = false
        stopWs()
        attempt = 0
        connect()
        return
      }
      if (ws && ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'visibility', visible: v }))
      else if (v && (!ws || ws.readyState > WS_OPEN)) {
        attempt = 0
        connect()
      }
    },
    onLink(cb) {
      linkCbs.add(cb)
      cb(link)
      return () => void linkCbs.delete(cb)
    }
  }
}
