// The loopback CDP relay: the engine's browser tools (browser-harness, browser_cdp, the CDP supervisor) connect to
// ws://127.0.0.1:<port>/cdp/<profile secret>/devtools/browser/<id> as to a Chrome, and reach only the views the
// BrowserManager made for that profile. Browser-level calls (Target.*, Browser.getVersion) are answered here; session
// calls go to the tab's webContents.debugger. Several clients share one debugger: ids are per client (each request is
// its own sendCommand), events go to every client attached to the tab.
// Security: 127.0.0.1 only; secret compared in constant time; Host must be our loopback name and port; any Origin is
// refused; the app's own webContents are never targets (only `backend.targets(profile)`, filled by the manager).
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { heldAllows, heldRefusal, heldEventAllowed, hostAllowed, originAllowed, parseRelayPath, type RelayRoute, type SecretBook } from './relay-routes'
import { errorMessage } from '../../shared/i18n/errors'

export interface RelayTargetInfo {
  targetId: string
  type: 'page'
  title: string
  url: string
}

export interface RelayBackend {
  /** The profile's own tabs, as the BrowserManager made them. Nothing else is ever a target. */
  targets(profile: string): RelayTargetInfo[]
  /** A page-level command on one tab (the manager registers input echoes and the bot cursor around it). */
  send(profile: string, targetId: string, method: string, params: Record<string, unknown>): Promise<unknown>
  createTarget(profile: string, url: string, background: boolean): Promise<string>
  closeTarget(profile: string, targetId: string): Promise<void>
  activateTarget(profile: string, targetId: string): void
  /** e.g. `Chrome/142.0.0.0` and the views' user agent, for Browser.getVersion and /json/version. */
  version(): { product: string; userAgent: string }
  /** A still picture of the tab shown when a hold begins (base64 png and jpeg): the bot's only screenshot while held. */
  still?(profile: string): Promise<HeldStill | null>
}

export interface HeldStill {
  targetId: string
  png: string
  jpeg: string
}

export interface RelayOptions {
  port: number
  /** Tests: an ephemeral port. */
  port0?: boolean
  backend: RelayBackend
  secrets: SecretBook
  /** The stable browser id in the profile's url (`/devtools/browser/<id>`). */
  browserIdOf(profile: string): string | undefined
  /** True while the owner holds the profile's browser: the bot's writes and live reads are refused, its events withheld. */
  isHeld(profile: string): boolean
  /** "Use the browser" is on for the profile: otherwise the relay does not serve it at all (default: always). */
  enabledOf?(profile: string): boolean
  /** The engine sent a command to the profile's browser (what it is for does not matter: the bot is at work). */
  onCommand?(profile: string): void
  /** Called with the port actually bound when the stored one was busy. */
  onPortChange?(port: number): void
  /** Never gets the url or a secret. */
  log?(msg: string): void
}

export interface CdpRelay {
  readonly port: number
  /** A CDP event of one tab, from its debugger. */
  event(profile: string, targetId: string, method: string, params: unknown): void
  targetCreated(profile: string, info: RelayTargetInfo): void
  targetChanged(profile: string, info: RelayTargetInfo): void
  targetDestroyed(profile: string, targetId: string): void
  /** The hold of a profile may have begun or ended: take the snapshot the bot reads from, or hand back what changed. */
  syncHold(profile: string): void
  /** Close every client of a profile (data cleared, browser turned off). */
  disconnect(profile: string): void
  clients(profile: string): number
  stop(): Promise<void>
}

interface Msg {
  id?: unknown
  method?: unknown
  params?: unknown
  sessionId?: unknown
}

class CdpError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }
}

const NOT_FOUND = -32601
const SERVER = -32000
const BAD_PARAMS = -32602
const HOST = '127.0.0.1'
const MAX_MESSAGE = 16 * 1024 * 1024

/** Browser-level methods we answer ourselves; every other one is refused (Browser.close, SystemInfo.*, …). */
const BROWSER_METHODS = new Set([
  'Browser.getVersion',
  'Browser.setDownloadBehavior',
  'Target.getTargets',
  'Target.setDiscoverTargets',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Target.createTarget',
  'Target.closeTarget',
  'Target.activateTarget',
  'Target.getTargetInfo',
  'Target.setAutoAttach'
])

class Client {
  /** Relay session id -> target id. */
  readonly sessions = new Map<string, string>()
  discover = false
  constructor(
    readonly ws: WebSocket,
    readonly profile: string,
    /** A `/devtools/page/<id>` client talks to one tab without sessions. */
    readonly page: string | null
  ) {}

  send(obj: object): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(obj))
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const newSession = (): string => crypto.randomBytes(16).toString('hex').toUpperCase()

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off('listening', onListening)
      reject(e)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, HOST)
  })
}

export async function startCdpRelay(opts: RelayOptions): Promise<CdpRelay> {
  const { backend, secrets } = opts
  const log = opts.log ?? ((m: string) => console.info(m))
  const clients = new Set<Client>()
  let port = 0

  /** The profile of a request whose path, Host and Origin all pass; null otherwise. */
  const authorize = (req: http.IncomingMessage): { route: RelayRoute; profile: string } | null => {
    if (!originAllowed(req.headers.origin) || !hostAllowed(req.headers.host, port)) return null
    const route = parseRelayPath(req.url)
    if (!route) return null
    const profile = secrets.profileOf(route.secret)
    if (!profile) return null
    if (opts.enabledOf && !opts.enabledOf(profile)) return null
    if (route.kind === 'browser' && route.id !== opts.browserIdOf(profile)) return null
    if (route.kind === 'page' && !backend.targets(profile).some((t) => t.targetId === route.targetId)) return null
    return { route, profile }
  }

  /** What the bot sees of a held profile: the targets and the still picture as they were when the hold began. */
  interface Snapshot {
    targets: RelayTargetInfo[]
    still: HeldStill | null
    /** Targets created during the hold (announced to discovering clients once it ends). */
    created: Set<string>
  }
  const snapshots = new Map<string, Snapshot>()
  const heldSnapshot = (profile: string): Snapshot | null => {
    if (!opts.isHeld(profile)) {
      if (snapshots.has(profile)) flush(profile)
      return null
    }
    let snap = snapshots.get(profile)
    if (!snap) {
      const s: Snapshot = { targets: backend.targets(profile).map((t) => ({ ...t })), still: null, created: new Set() }
      snap = s
      snapshots.set(profile, s)
      void backend
        .still?.(profile)
        .then((pic) => {
          if (snapshots.get(profile) === s) s.still = pic
        })
        .catch(() => undefined)
    }
    return snap
  }
  /** The hold ended: discovering clients learn the tabs opened and the pages loaded meanwhile. */
  const flush = (profile: string): void => {
    const snap = snapshots.get(profile)
    snapshots.delete(profile)
    if (!snap) return
    const now = backend.targets(profile)
    for (const c of forProfile(profile)) {
      if (!c.discover) continue
      for (const t of now) {
        if (snap.created.has(t.targetId)) c.send({ method: 'Target.targetCreated', params: { targetInfo: info(t, attachedTo(t.targetId)) } })
        else c.send({ method: 'Target.targetInfoChanged', params: { targetInfo: info(t, attachedTo(t.targetId)) } })
      }
    }
  }
  /** The bot's view of the targets: live, or the snapshot while held. */
  const visibleTargets = (profile: string): RelayTargetInfo[] => heldSnapshot(profile)?.targets ?? backend.targets(profile)

  const wsBase = (secret: string) => `ws://${HOST}:${port}/cdp/${secret}/devtools`

  const server = http.createServer((req, res) => {
    const ok = authorize(req)
    // One answer for every refusal: nothing tells a prober whether the secret, the Host or the path was wrong.
    if (!ok || ok.route.kind === 'browser' || ok.route.kind === 'page') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
      return
    }
    if (req.method !== 'GET' && req.method !== 'PUT') {
      res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET' }).end('Method not allowed')
      return
    }
    const { route, profile } = ok
    const v = backend.version()
    const body =
      route.kind === 'version'
        ? {
            Browser: v.product,
            'Protocol-Version': '1.3',
            'User-Agent': v.userAgent,
            'V8-Version': '',
            'WebKit-Version': '',
            webSocketDebuggerUrl: `${wsBase(route.secret)}/browser/${opts.browserIdOf(profile)}`
          }
        : backend.targets(profile).map((t) => ({
            id: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
            description: '',
            webSocketDebuggerUrl: `${wsBase(route.secret)}/page/${t.targetId}`
          }))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body))
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    const ok = authorize(req)
    if (!ok || (ok.route.kind !== 'browser' && ok.route.kind !== 'page')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const page = ok.route.kind === 'page' ? ok.route.targetId : null
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c = new Client(ws, ok.profile, page)
      clients.add(c)
      ws.on('message', (data) => void onMessage(c, data.toString()))
      ws.on('close', () => clients.delete(c))
      ws.on('error', () => clients.delete(c))
    })
  })

  const info = (t: RelayTargetInfo, attached = false) => ({ targetId: t.targetId, type: t.type, title: t.title, url: t.url, attached, canAccessOpener: false, browserContextId: 'nisso' })
  const targetOf = (profile: string, id: string): RelayTargetInfo | undefined => backend.targets(profile).find((t) => t.targetId === id)
  const attachedTo = (id: string): boolean => [...clients].some((c) => c.page === id || [...c.sessions.values()].includes(id))

  /** Refuses a write while the owner holds the browser; checked right before the command is handed over. */
  const guard = (c: Client, method: string): void => {
    if (opts.isHeld(c.profile) && !heldAllows(method)) throw new CdpError(SERVER, heldRefusal())
  }

  async function browserCall(c: Client, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!BROWSER_METHODS.has(method)) {
      log(`CDP relay: unsupported browser-level method ${method.slice(0, 80)}`)
      throw new CdpError(NOT_FOUND, `'${method}' wasn't found`)
    }
    guard(c, method)
    switch (method) {
      case 'Browser.getVersion': {
        const v = backend.version()
        return { protocolVersion: '1.3', product: v.product, revision: '', userAgent: v.userAgent, jsVersion: '' }
      }
      case 'Browser.setDownloadBehavior':
        // Downloads always go to the profile's own folder; the bot cannot point them elsewhere.
        return {}
      case 'Target.getTargets':
        return { targetInfos: visibleTargets(c.profile).map((t) => info(t, attachedTo(t.targetId))) }
      case 'Target.setDiscoverTargets': {
        const on = params.discover === true
        if (on && !c.discover) for (const t of backend.targets(c.profile)) c.send({ method: 'Target.targetCreated', params: { targetInfo: info(t, attachedTo(t.targetId)) } })
        c.discover = on
        return {}
      }
      case 'Target.setAutoAttach':
        return {}
      case 'Target.getTargetInfo': {
        const id = str(params.targetId)
        if (!id) return { targetInfo: { targetId: opts.browserIdOf(c.profile) ?? 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } }
        const t = visibleTargets(c.profile).find((x) => x.targetId === id)
        if (!t) throw new CdpError(BAD_PARAMS, 'No target with given id found')
        return { targetInfo: info(t, attachedTo(id)) }
      }
      case 'Target.attachToTarget': {
        const id = str(params.targetId)
        const t = targetOf(c.profile, id)
        if (!t) throw new CdpError(BAD_PARAMS, 'No target with given id found')
        if (params.flatten === false) throw new CdpError(SERVER, 'Only flatten sessions are supported')
        const sessionId = newSession()
        c.sessions.set(sessionId, id)
        c.send({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: info(t, true), waitingForDebugger: false } })
        return { sessionId }
      }
      case 'Target.detachFromTarget': {
        const sessionId = str(params.sessionId)
        const id = c.sessions.get(sessionId)
        if (!id) throw new CdpError(BAD_PARAMS, 'No session with given id')
        c.sessions.delete(sessionId)
        c.send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: id } })
        return {}
      }
      case 'Target.createTarget': {
        const url = str(params.url) || 'about:blank'
        return { targetId: await backend.createTarget(c.profile, url, params.background === true) }
      }
      case 'Target.closeTarget': {
        const id = str(params.targetId)
        if (!targetOf(c.profile, id)) throw new CdpError(BAD_PARAMS, 'No target with given id found')
        await backend.closeTarget(c.profile, id)
        return { success: true }
      }
      case 'Target.activateTarget': {
        const id = str(params.targetId)
        if (!targetOf(c.profile, id)) throw new CdpError(BAD_PARAMS, 'No target with given id found')
        backend.activateTarget(c.profile, id)
        return {}
      }
    }
    throw new CdpError(NOT_FOUND, `'${method}' wasn't found`)
  }

  async function sessionCall(c: Client, targetId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    // Inside a page session Target.* stays ours: a page cannot reach other targets through its debugger.
    if (method === 'Target.setAutoAttach' || method === 'Target.setDiscoverTargets') return {}
    if (method === 'Target.getTargetInfo') {
      const t = visibleTargets(c.profile).find((x) => x.targetId === targetId) ?? targetOf(c.profile, targetId)
      if (!t) throw new CdpError(SERVER, 'Session with given id not found.')
      return { targetInfo: info(t, true) }
    }
    if (method.startsWith('Target.') || method.startsWith('Browser.')) throw new CdpError(NOT_FOUND, `'${method}' wasn't found`)
    guard(c, method)
    const snap = heldSnapshot(c.profile)
    if (snap && method === 'Page.captureScreenshot') {
      // The picture from when the owner took over, never a live one.
      if (snap.still?.targetId !== targetId) throw new CdpError(SERVER, heldRefusal())
      return { data: params.format === 'jpeg' ? snap.still.jpeg : snap.still.png }
    }
    return backend.send(c.profile, targetId, method, params)
  }

  async function onMessage(c: Client, raw: string): Promise<void> {
    let m: Msg
    try {
      m = JSON.parse(raw) as Msg
    } catch {
      return
    }
    if (typeof m.id !== 'number' && typeof m.id !== 'string') return
    opts.onCommand?.(c.profile)
    const id = m.id
    const method = str(m.method)
    const params = obj(m.params)
    const sessionId = typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : undefined
    const reply = (body: object) => c.send({ id, ...body, ...(sessionId ? { sessionId } : {}) })
    try {
      if (!method) throw new CdpError(BAD_PARAMS, 'Message must have a method')
      let result: unknown
      if (sessionId) {
        const targetId = c.sessions.get(sessionId)
        if (!targetId || !targetOf(c.profile, targetId)) throw new CdpError(SERVER, 'Session with given id not found.')
        result = await sessionCall(c, targetId, method, params)
      } else if (c.page) {
        if (!targetOf(c.profile, c.page)) throw new CdpError(SERVER, 'Target closed')
        result = await sessionCall(c, c.page, method, params)
      } else {
        result = await browserCall(c, method, params)
      }
      reply({ result: result ?? {} })
    } catch (e) {
      const code = e instanceof CdpError ? e.code : SERVER
      // A coded app error reaches the bot as text (Hungarian until the prompts move to English).
      const message = e instanceof Error ? errorMessage(e) : 'Internal error'
      reply({ error: { code, message } })
    }
  }

  if (opts.port0) port = await listen(server, 0)
  else {
    try {
      port = await listen(server, opts.port)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      port = await listen(server, 0)
      log(`CDP relay: port ${opts.port} is busy, using ${port}.`)
      opts.onPortChange?.(port)
    }
  }
  log(`CDP relay listening on ${HOST}:${port}`)

  const forProfile = (profile: string) => [...clients].filter((c) => c.profile === profile)

  return {
    get port() {
      return port
    },
    event(profile, targetId, method, params) {
      if (heldSnapshot(profile)) {
        // A request the bot intercepted before the hold must not hang the owner's page: let it through unchanged, unseen.
        const requestId = obj(params).requestId
        if (method === 'Fetch.requestPaused' && typeof requestId === 'string') void backend.send(profile, targetId, 'Fetch.continueRequest', { requestId }).catch(() => undefined)
        if (method === 'Fetch.authRequired' && typeof requestId === 'string')
          void backend.send(profile, targetId, 'Fetch.continueWithAuth', { requestId, authChallengeResponse: { response: 'Default' } }).catch(() => undefined)
        if (!heldEventAllowed(method)) return
      }
      for (const c of forProfile(profile)) {
        if (c.page === targetId) c.send({ method, params })
        for (const [sessionId, id] of c.sessions) if (id === targetId) c.send({ method, params, sessionId })
      }
    },
    targetCreated(profile, t) {
      const snap = heldSnapshot(profile)
      if (snap) {
        snap.created.add(t.targetId)
        return
      }
      for (const c of forProfile(profile)) if (c.discover) c.send({ method: 'Target.targetCreated', params: { targetInfo: info(t, false) } })
    },
    targetChanged(profile, t) {
      if (heldSnapshot(profile)) return // a title or url change would show where the owner is
      for (const c of forProfile(profile)) if (c.discover) c.send({ method: 'Target.targetInfoChanged', params: { targetInfo: info(t, attachedTo(t.targetId)) } })
    },
    targetDestroyed(profile, targetId) {
      const snap = snapshots.get(profile)
      if (snap) {
        snap.targets = snap.targets.filter((t) => t.targetId !== targetId)
        snap.created.delete(targetId)
      }
      for (const c of forProfile(profile)) {
        for (const [sessionId, id] of [...c.sessions]) {
          if (id !== targetId) continue
          c.sessions.delete(sessionId)
          c.send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } })
        }
        if (c.discover) c.send({ method: 'Target.targetDestroyed', params: { targetId } })
        if (c.page === targetId) c.ws.close()
      }
    },
    syncHold(profile) {
      heldSnapshot(profile)
    },
    disconnect(profile) {
      for (const c of forProfile(profile)) c.ws.close()
    },
    clients: (profile) => forProfile(profile).length,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.ws.terminate()
        wss.close()
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
