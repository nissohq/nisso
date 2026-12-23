// HTTP/WebSocket bridge for the paired phone. Two loopback listeners (spec https pairing §6.6, D13):
// - tailnet (always): reached through `tailscale serve`. Gates: Tailscale owner header, then a legacy device token or a
//   device session, remote policy, handler (0.3.0 behaviour unchanged).
// - public (with `publicPort`, or between `openPublic` and `closePublic`): reached only through the edge (Caddy on the VPS,
//   Tailscale Funnel on the Mac), which names the client IP (a request without it is refused). Gates: failures counted by source, device session (never a legacy token, never a Tailscale header), scope for the route, remote policy, handler.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { isIP, type Socket } from 'node:net'
import { finished, type Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Broadcaster } from '../broadcast'
import type { ChatService } from '../chat/service'
import type { Handlers } from '../ipc'
import { IPC } from '../../shared/ipc'
import { foreignRequest } from '../web-guard'
import type { MachineState } from '../../shared/machines-inbox'
import type { InboxItem } from '../../shared/inbox'
import { botLabel } from '../../shared/main-bot'
import type { ProjectItems } from '../../shared/projects'
import type { PublishedAppView } from '../../shared/apps'
import { DESK_PUSH_CHANNELS, PUSH_CHANNELS, WITH_FILES, decodeArgs, encodeArgs, isRemoteChannel } from '../../shared/remote'
import { UPLOAD_PIECE, type PushTarget, type PushWhen, type PushWhenState } from '../../shared/mobile'
import type { DeviceStore } from './devices'
import { validatePushTarget } from './push'
import { SECRET_METHODS } from '../../shared/chat'
import { goneError, holdStaged, isFrom } from '../chat/staging'
import { UploadRefused, type Uploads } from '../chat/uploads'
import { encodeError } from '../../shared/i18n/errors'
import { BRIDGE_API, widgetList } from '../../shared/widget'
import { tMain } from '../i18n'
import { compressed, deliver, encodingFor, isText, pace } from './answer'
import { readAway, whenClosed, type GuestProxy } from './proxy'
import { ipKey } from '../../core/auth/rate-limit'
import { authenticate, type Authenticator, type Principal, type Scope, type Via } from '../../core/auth/types'
import { FUNNEL_LIMITS, Room } from './funnel-limits'
import { NET_MEMORY_TIMEOUT_MS, NetMemory } from './net-memory'
import { execFileExec, type Exec } from './tailscale'
import { Counter } from '../public-limits'
import { legacyAuthenticator, legacyPrincipal, sessionAuthenticator, tokenPrincipal, type BridgeAuth } from './auth'
import { inside, realish } from '../docs/guard'
import { createAppTickets, type AppTicket } from './appTickets'
import { createDeadTicketMemory, type DeadTicketMemory } from './dead-tickets'

/** Who asks the sync hub on the public listener. `gone`, to ask after every wait for a body: the device was revoked, or the listener closed. */
export type SyncCaller = Principal & { gone(): boolean }

export interface BridgeOpts {
  handlers: Handlers
  /**
   * A headless server: what the Mac app's own view of it (a `desk` device) gets besides `handlers`, and instead of an
   * entry there of the same name. Any other device never reaches these.
   */
  deskHandlers?: Handlers
  devices: DeviceStore
  broadcaster: Broadcaster
  chat: Pick<ChatService, 'open' | 'close' | 'create' | 'clientGone' | 'pendingMethod'>
  snapshot: () => { conn: unknown; inbox: unknown }
  /** What a bot is called, for the widget's list; without it only the main assistant has its name. */
  botName?: (profile: string) => string
  staticDir: string
  ownerLogin: () => string | null
  devMode: boolean
  /** This machine has no screen of its own (the server on a VPS): its page also gets what is set on the Mac elsewhere. */
  headless?: boolean
  port: number
  /** Time allowed for the WS hello (default 5 s; tests pass a few ms). */
  helloTimeoutMs?: number
  /** WS heartbeat period (default 20 s): a socket that misses one pong is terminated. */
  heartbeatMs?: number
  /** How long a socket that is ended (revoked, or the public listener closes) gets to take its close before it is terminated (default 1 s). */
  revokeGraceMs?: number
  /** 30: `GET /api/home` (gate 1 + device token): this machine's view of the home; absent = 404. */
  homeState?: () => { home: string; generation: number; url: string } | null
  /** 30: a guest forwards `/api/*` and `/api/events` to the home (after its own gate 1). A home has none. */
  proxy?: GuestProxy | null
  /**
   * Spec 2026-12-12: the sync hub's `/api/sync/*` routes (the VPS in shared mode), after gate 1; they check the sync
   * token themselves (no device token). Resolves false for a path that is not one of them.
   */
  sync?: ((req: http.IncomingMessage, res: http.ServerResponse, pathname: string, principal?: SyncCaller | null) => Promise<boolean>) | null
  /**
   * Spec https pairing §6: device keys, sessions, the audit log and `/api/ping` + `/api/auth/*`. Without it only 0.3.0's
   * legacy tokens work and there is no public listener.
   */
  auth?: BridgeAuth | null
  /** Opens the public listener at the start, on this port (the edge's upstream, 47805); null/absent = not then. Needs `auth`. */
  publicPort?: number | null
  /**
   * Who says where a public request comes from: 'edge' (default, the VPS): Caddy, in X-Nisso-Client-IP; 'funnel' (the
   * Mac): Tailscale, in X-Forwarded-For. The other one's header is never read.
   */
  clientIpFrom?: 'edge' | 'funnel'
  /**
   * The public address, when there is one: that listener then answers for its name alone, and everything else is 404 before
   * anything is done with it; null: there is none now, so all of it is. Left out on the VPS, where Caddy knows the names.
   */
  publicOrigin?: () => string | null
  /** The limits behind Funnel that differ from FUNNEL_LIMITS (tests). With 'edge' there are none: Caddy has its own. */
  funnelLimits?: Partial<typeof FUNNEL_LIMITS>
  /** Runs what tells how much network memory is in use (tests). */
  netstat?: Exec
  /**
   * Spec https pairing phase 5, the cutover: false refuses 0.3.0's long-lived phone tokens on the tailnet too (every
   * device then proves its key). Default true: 0.3.0 installs are unchanged.
   */
  legacyTokens?: boolean
  /**
   * The owner's document folders (absolute). A phone writes only inside them, though the Mac's window may write anywhere
   * in the Documents places (Downloads and the home folder too). Without it the phone writes no document at all.
   */
  docFolders?: () => readonly string[]
  /** A server: what it tells the owner's Mac of itself (`/api/auth/machine`); without it that route is 404. */
  machineState?: () => Promise<MachineState>
  /** Files that come in pieces; without it the /api/upload routes are 404. */
  uploads?: Uploads
  /** Notifications for the phone (Web Push, or the iPhone app's); without it the /api/push routes are 404. */
  /**
   * Published apps, for a phone that opens one (`appTicket`, `/api/app/<ticket>/…`): an app's current version (null: no
   * such app) and the loopback port of the apps server (null: it is not up). Without it there is neither.
   */
  apps?: { currentVersion(slug: string): number | null; port(): number | null } | null
  /**
   * The scheme the phone reaches this bridge by, for the app page's connect-src: 'https' (default: tailscale serve,
   * Funnel and Caddy end TLS in front of every listener), 'http' for the plain loopback dev listener.
   */
  appScheme?: 'http' | 'https'
  /** The app tickets' clock (tests). */
  appTicketClock?: () => number
  /** The memory of unknown tickets per source (tests, to read its size); default: a new one on the tickets' clock. */
  deadTickets?: DeadTicketMemory
  push?: {
    publicKey(): string
    subscribe(deviceId: string, target: PushTarget): void
    unsubscribe(deviceId: string): void
    test(deviceId: string): Promise<void>
    when(deviceId: string): PushWhenState
    setWhen(deviceId: string, when: PushWhen): void
  }
}

export interface Bridge {
  port: number
  /** The public listener's port, or null while there is none. */
  readonly publicPort: number | null
  /**
   * Opens the public listener on this loopback port (0: any) and gives the port. Waits for one that is closing. Rejects,
   * with nothing left behind, without `auth`, while one is open or opening, when the port is in use, when `closePublic`
   * or `close` is called meanwhile, and after `close`.
   */
  openPublic(port: number): Promise<number>
  /**
   * Closes it and ends what came in there: sockets with 1001, requests without an answer. What has begun by then is told
   * so if it can be (a transcription), else it runs to its end; what has not begins no more. Never rejects; nothing
   * happens while it is closed. The tailnet listener does not notice.
   */
  closePublic(): Promise<void>
  /** Ends what came in there as `closePublic` does, at once, and goes on listening: for while the address still leads here. */
  dropPublic(): void
  close(): Promise<void>
  anyVisible(): boolean
  /** Devices with an authenticated socket whose last report was visible. */
  visibleDeviceIds(): Set<string>
}

const HOST = '127.0.0.1'
const HELLO_TIMEOUT_MS = 5000
const HEARTBEAT_MS = 20_000
const REVOKE_GRACE_MS = 1000
const MAX_RPC_BODY = 25 * 1024 * 1024
const MAX_PAIR_BODY = 4 * 1024
const MAX_WS_MESSAGE = 64 * 1024
/** Sockets that have not said a valid hello yet: per source, and over all (then the oldest goes, not the new one). */
export const MAX_PENDING_WS = 8
const MAX_PENDING_WS_ALL = 500
const CLOSE_UNAUTHORIZED = 4401
const CLOSE_AWAY = 1001
const CLOSE_POLICY = 1008
const AUTH_REFUSED = 'auth.refused'
const PAIR_ERROR = encodeError('mobile.pairInvalid')
export const FORBIDDEN_ERROR = encodeError('mobile.forbidden')
export const UNAUTHORIZED_ERROR = encodeError('common.noPermission')

export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'"

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
}

/** A file of the build whose name changes with what is in it. */
const HASHED = /^\/assets\/[^/]+-[\w-]{8}\.\w+$/

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/** IPC channel value -> IPC key, for the channels the phone receives. */
const PUSH_KEY_BY_CHANNEL = new Map<string, string>(
  Object.values(PUSH_CHANNELS).map((key) => [(IPC as Record<string, string>)[key], key])
)

const DESK_PUSH_KEY_BY_CHANNEL = new Map<string, string>(
  Object.values(DESK_PUSH_CHANNELS).map((key) => [(IPC as Record<string, string>)[key], key])
)

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  deliver(res, data)
}

function readBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) return reject(new HttpError(413, encodeError('mobile.tooLarge')))
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (c: Buffer) => {
      if (failed) return
      size += c.length
      if (size > limit) {
        failed = true
        reject(new HttpError(413, encodeError('mobile.tooLarge')))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (failed) return
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new HttpError(400, encodeError('mobile.badRequest')))
      }
    })
    req.on('error', (e) => {
      if (!failed) reject(e)
    })
  })
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// A published app's address is this machine's own loopback: it opens on the Mac only.
const withoutUrls = <T extends { url: string | null }>(apps: T[]): T[] => apps.map((a) => ({ ...a, url: null }))

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

const DENIED = encodeError('mobile.macOnly')
/** Published apps live in a Mac's app: a machine without them (the VPS) says so, not "not found" (as if it were too old). */
const APPS_MAC_ONLY = encodeError('apps.macOnly')

/**
 * The page's policy. The sandbox gives bot-made code an opaque origin (no storage, no cookies, nothing shared with the
 * phone page or this API); it may open a window (the phone's viewer asks the owner first), never one that escapes the
 * sandbox. An opaque origin matches no `'self'` in WebKit's connect-src, so that names the ticket's own address:
 * `<scheme>://<host>/api/app/<ticket>/`, or `'none'` where there is no valid one. Only the Mac app's own page of this
 * server frames one (a tab of its), so only its tickets give `'self'` as `ancestors`.
 */
export function appPageCsp(connect: string, ancestors: "'none'" | "'self'" = "'none'"): string {
  return `sandbox allow-scripts allow-forms allow-popups; default-src 'self' 'unsafe-inline' data: blob:; connect-src ${connect}; frame-ancestors ${ancestors}; base-uri 'self'; form-action 'self'`
}
/** A Host that may be written into a policy: a name or address, a port, nothing else. */
const POLICY_HOST = /^[A-Za-z0-9.:[\]-]{1,255}$/

/**
 * Every answer under `/api/app/` has these, whatever the apps server or anybody before it says (a ticket that stands
 * then gets its own connect-src, see `appPageCsp`). The page's `_live` fetches are cross-origin from its opaque origin,
 * so they may read their answer; no credentials ever travel.
 */
export const APP_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': appPageCsp("'none'"),
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
}
const APP_ROUTE = /^\/api\/app(\/|$)/
/** `/api/app/<ticket>/<rest>`, from the raw (not decoded) pathname. */
const APP_PATH = /^\/api\/app\/([^/]+)\/(.*)$/
/** The ticket of an `/api/app/<ticket>…` path, slash or not. */
const APP_TICKET_OF = /^\/api\/app\/([^/]+)/
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
/** The answer to a CORS preflight of the page (a `_live` POST with a JSON body asks one first). */
const APP_PREFLIGHT_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Methods': 'GET, HEAD, POST',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '600'
}

/**
 * The rest of an app's path, each piece decoded and encoded again; null for one that could lead anywhere else (`.`,
 * `..`, an empty piece, a slash or backslash or NUL inside one, a bad escape). The apps server checks its files too.
 */
export function appRest(raw: string): string | null {
  const parts = raw.split('/')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '' && i === parts.length - 1) {
      out.push('')
      break
    }
    let s: string
    try {
      s = decodeURIComponent(parts[i])
    } catch {
      return null
    }
    if (s === '' || s === '.' || s === '..' || /[/\\\0]/.test(s)) return null
    out.push(encodeURIComponent(s))
  }
  return out.join('/')
}

/**
 * Language, Your name and the document folders change on the Mac only; the frozen tool-alias slug never changes
 * through prefs at all (refused here too); other app prefs are fine from the phone.
 */
export const MAC_ONLY_PREFS = ['language', 'ownerName', 'documentRoots', 'toolAliasSlug', 'theme', 'edgeTab', 'edgeGlass']
/** False when the patch in args[0] touches any of the Mac-only keys. */
function remotePatchOk(args: unknown[], macOnly: readonly string[]): boolean {
  const p = args[0]
  if (!p || typeof p !== 'object') return true
  return !macOnly.some((k) => k in p)
}
const remoteSetAppPrefsOk = (args: unknown[]): boolean => remotePatchOk(args, MAC_ONLY_PREFS)

/**
 * The paths a phone's document write touches, by call: `below` must lie inside a document folder (the document, what is
 * renamed, moved or trashed, and where it goes), `within` may also be a folder itself (where a new one is made, where a
 * move goes). null: not a write of a document.
 */
export function phoneDocWritePaths(key: string, args: unknown[]): { below: unknown[]; within: unknown[] } | null {
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v])
  switch (key) {
    case 'docWrite':
    case 'docSaveImage':
    case 'docRestore':
    case 'docStash':
    case 'docSetFavorite':
    case 'docShare':
      return { below: [args[0]], within: [] }
    case 'docCreate':
    case 'docMkdir':
      return { below: [], within: [args[0]] }
    case 'docRename':
      return { below: [args[0], typeof args[0] === 'string' && typeof args[1] === 'string' ? path.join(path.dirname(args[0]), args[1]) : args[1]], within: [] }
    case 'docTrash':
      return { below: list(args[0]), within: [] }
    case 'docMove': {
      const from = list(args[0])
      const dest = args[1]
      return { below: [...from, ...from.map((p) => (typeof p === 'string' && typeof dest === 'string' ? path.join(dest, path.basename(p)) : dest))], within: [dest] }
    }
    default:
      return null
  }
}

/** Whether every path is an absolute one inside a document folder (or, for `within`, one itself), both as given and after its symlinks. */
async function insideDocFolders(want: { below: unknown[]; within: unknown[] }, folders: readonly string[]): Promise<boolean> {
  const roots = folders.filter((r) => typeof r === 'string' && path.isAbsolute(r)).map((r) => path.resolve(r))
  if (!roots.length || !(want.below.length + want.within.length)) return false
  // A folder that cannot be resolved counts as given; a path that cannot (ENOTDIR, EACCES...) is outside.
  const real = (p: string): Promise<string | null> => realish(p).catch(() => null)
  const all = [...new Set([...roots, ...(await Promise.all(roots.map(async (r) => (await real(r)) ?? r)))])]
  const check = async (raw: unknown, mayBeFolder: boolean): Promise<boolean> => {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.includes('\0') || raw.split(/[\\/]/).includes('..')) return false
    const abs = path.resolve(raw)
    const r = await real(abs)
    // Inside some folder; and what is written, renamed, moved or trashed is no folder itself, nor holds one (folders may nest).
    const ok = (p: string) => all.some((f) => inside(p, f)) && (mayBeFolder || !all.some((f) => inside(f, p)))
    return r !== null && ok(abs) && ok(r)
  }
  for (const p of want.below) if (!(await check(p, false))) return false
  for (const p of want.within) if (!(await check(p, true))) return false
  return true
}

/** The public listener, from the moment it begins to open until it is closed. */
interface PublicDoor {
  server: http.Server
  connections: Set<Socket>
  opening: Promise<number>
  port: number | null
  closing: Promise<void> | null
  /** How often what came in here was ended while it went on listening. */
  drops: number
}

export function startBridge(o: BridgeOpts): Promise<Bridge> {
  const root = path.resolve(o.staticDir)
  const helloTimeoutMs = o.helloTimeoutMs ?? HELLO_TIMEOUT_MS
  const heartbeatMs = o.heartbeatMs ?? HEARTBEAT_MS
  const revokeGraceMs = o.revokeGraceMs ?? REVOKE_GRACE_MS

  /** Listener bodies must never throw in main: log and carry on. */
  const safe = (what: string, fn: () => void): void => {
    try {
      fn()
    } catch (e) {
      console.error(`[mobile] ${what}:`, e)
    }
  }

  function tailscaleOk(req: http.IncomingMessage): boolean {
    if (o.devMode) return true
    const owner = o.ownerLogin()
    const header = req.headers['tailscale-user-login']
    return !!owner && typeof header === 'string' && header === owner
  }

  // ---- static ----

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, via: Via): Promise<void> {
    const notFound = () => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' })
      res.end('Not found')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    const rawPath = (req.url ?? '/').split('?')[0].split('#')[0]
    let rel: string
    try {
      rel = decodeURIComponent(rawPath)
    } catch {
      return notFound()
    }
    if (rel.includes('\0') || rel.includes('\\')) return notFound()
    // `/pair#code=…` (spec https pairing §6.3) is the same page; the code stays in the fragment.
    if (rel === '/' || rel === '' || rel === '/pair') rel = '/mobile.html'
    const file = path.resolve(root, '.' + rel)
    if (!file.startsWith(root + path.sep)) return notFound()
    let stat: fs.Stats
    let real: string
    let realRoot: string
    try {
      realRoot = fs.realpathSync(root)
      real = fs.realpathSync(file)
      stat = fs.statSync(real)
    } catch {
      return notFound()
    }
    // A symlink inside staticDir must not lead outside it either.
    if (!stat.isFile() || !real.startsWith(realRoot + path.sep)) return notFound()
    const ext = path.extname(real).toLowerCase()
    const headers: Record<string, string | number> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    }
    if (ext === '.html' || path.basename(real) === 'sw.js') headers['Cache-Control'] = 'no-cache'
    // The less the phone has to load, the less anybody can keep from it.
    else if (HASHED.test(rel)) headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    let body: Buffer | null = null
    if (isText(ext)) {
      headers.Vary = 'Accept-Encoding'
      const how = encodingFor(req)
      if (how) {
        body = await compressed(real, stat, how)
        headers['Content-Encoding'] = how
        headers['Content-Length'] = body.length
      }
    }
    const isRefused = isFunnel && via === 'public' && !(await mayHaveFile(req, res))
    // Whoever hung up meanwhile; a file opened for them would stay open.
    if (res.destroyed) return
    if (isRefused) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Retry-After': 10, Connection: 'close' })
      return void res.end('Busy, try again soon')
    }
    res.writeHead(200, headers)
    if (req.method === 'HEAD') return void res.end()
    deliver(res, body ?? fs.createReadStream(real))
  }

  // ---- api ----

  /** Whether a request was ended with all that came in by its public listener; absent for the tailnet one. */
  const isEnded = new WeakMap<http.IncomingMessage, () => boolean>()
  /** Around every wait for a body: a request goes no further whose listener was closed meanwhile, or whose `device` was revoked. */
  function still<T>(req: http.IncomingMessage, body: T, device?: string | null): T {
    if (isEnded.get(req)?.()) throw new Error('The public listener was closed')
    if (device && !o.devices.get(device)) throw new HttpError(401, UNAUTHORIZED_ERROR)
    return body
  }

  // ---- document watches, per device ----

  /**
   * What each paired device watches, and how often (a phone may have a document open in two places). The service counts
   * the watches of the Mac's window and of the phones together; the bridge gives back what a device took when its last
   * socket goes, when it is revoked, and when the bridge closes. A document's text goes only to the devices watching it.
   */
  const docWatches = new Map<string, Map<string, number>>()
  /** Devices with watches but no socket at the last heartbeat: their watches end at the next one. */
  const docOrphans = new Set<string>()
  /** As the service keys its watches (`guard.check` gives the resolved path). */
  const docKey = (p: unknown): string => path.resolve(String(p ?? ''))
  function watchDoc(deviceId: string, p: unknown): void {
    const mine = docWatches.get(deviceId) ?? new Map<string, number>()
    const k = docKey(p)
    mine.set(k, (mine.get(k) ?? 0) + 1)
    docWatches.set(deviceId, mine)
  }
  /** False when the device does not watch it: then nothing is given back. */
  function unwatchDoc(deviceId: string, p: unknown): boolean {
    const mine = docWatches.get(deviceId)
    const k = docKey(p)
    const n = mine?.get(k) ?? 0
    if (!mine || n <= 0) return false
    if (n > 1) mine.set(k, n - 1)
    else mine.delete(k)
    if (!mine.size) docWatches.delete(deviceId)
    return true
  }
  /** Gives back the device's watches (all it holds, or the ones named), as many times as it took each. */
  function endDocWatches(deviceId: string, which?: Map<string, number>): void {
    if (!which) {
      which = docWatches.get(deviceId)
      docWatches.delete(deviceId)
      docOrphans.delete(deviceId)
    }
    const unwatch = o.deskHandlers?.[IPC.docUnwatch] ?? o.handlers[IPC.docUnwatch]
    if (!which || !unwatch) return
    for (const [p, n] of which)
      for (let i = 0; i < n; i++)
        safe('doc unwatch', () => void Promise.resolve(unwatch(p)).catch((e) => console.error('[mobile] doc unwatch:', errorMessage(e))))
  }
  const watchesDoc = (deviceId: string | null, p: unknown): boolean => !!deviceId && (docWatches.get(deviceId)?.get(docKey(p)) ?? 0) > 0

  async function handlePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = (await readBody(req, MAX_PAIR_BODY)) as { code?: unknown; name?: unknown } | null
    const code = body && typeof body.code === 'string' ? body.code : ''
    const name = body && typeof body.name === 'string' ? body.name : ''
    const r = code ? o.devices.exchange(code, name) : null
    if (!r) return sendJson(res, 400, { error: PAIR_ERROR })
    sendJson(res, 200, r)
  }

  /** The Mac app's own view of this server: the owner's window on it, with what the Mac's window may do there. */
  const isDesk = (deviceId: string | null): boolean => o.headless === true && !!deviceId && o.devices.get(deviceId)?.desk === true

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse, key: string, device: { id: string }): Promise<void> {
    // Gate 2 (the device principal with the remote scope) already ran.
    // Gate 3: remote policy.
    const desk = isDesk(device.id)
    if (!isRemoteChannel(key, o.headless, desk)) return sendJson(res, 403, { error: DENIED })
    // Answered here: the ticket is tied to the device that asks.
    if (key === 'appTicket') return o.apps ? handleAppTicket(req, res, device, o.apps) : sendJson(res, 403, { error: APPS_MAC_ONLY })
    // Gate 4: a handler exists.
    const channel = own(IPC, key) ? (IPC as Record<string, string>)[key] : undefined
    const deskHandler = desk && channel && o.deskHandlers && own(o.deskHandlers, channel) ? o.deskHandlers[channel] : undefined
    const handler = deskHandler ?? (channel && own(o.handlers, channel) ? o.handlers[channel] : undefined)
    if (!handler && key === 'appsList') return sendJson(res, 403, { error: APPS_MAC_ONLY })
    if (!handler) return sendJson(res, 404, { error: 'Not found' })

    const body = still(req, await readBody(req, MAX_RPC_BODY), device.id) as { args?: unknown } | null
    const rawArgs = body && Array.isArray(body.args) ? body.args : null
    if (!rawArgs) return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
    const args = decodeArgs(rawArgs) as unknown[]
    const client = `device:${device.id}`
    // Language, owner name and folders stay on the Mac (the phone shows them read-only; this closes the bridge path).
    if (key === 'setAppPrefs' && !desk && !remoteSetAppPrefsOk(args)) return sendJson(res, 403, { error: DENIED })
    // Passwords stay on the Mac: the phone may not answer a sudo/secret prompt (not even with a decline).
    if (key === 'chatRespond' && !desk && SECRET_METHODS.has(o.chat.pendingMethod(String(args[0])) ?? '')) return sendJson(res, 403, { error: DENIED })

    // A phone writes documents only inside the document folders (the Mac's window keeps its wider reach).
    const docPaths = desk ? null : phoneDocWritePaths(key, args)
    if (docPaths && !(await insideDocFolders(docPaths, o.docFolders?.() ?? []))) return sendJson(res, 200, { ok: false, error: encodeError('docs.outside') })

    // A path is not just any path: with a message goes what this device has sent here before.
    const files = WITH_FILES.has(key) ? args[2] : null
    if (Array.isArray(files)) {
      if (!files.every((f) => typeof f === 'string')) return sendJson(res, 403, { error: encodeError('chat.fileGone') })
      const strange = files.filter((f) => !isFrom(f, device.id))
      if (strange.length) return sendJson(res, 403, { error: goneError(strange).message })
    }
    const release = Array.isArray(files) ? holdStaged(files as string[]) : null

    let value: unknown
    try {
      if (key === 'chatOpen') value = await o.chat.open(String(args[0]), str(args[1]) ?? 'default', client)
      else if (key === 'chatCreate')
        value = await o.chat.create(str(args[0]) ?? 'default', str(args[1]), str(args[2]), str(args[3]), client, ...(str(args[4]) ? [{ projectId: str(args[4]) }] : []))
      else if (key === 'dictationMaySwitch') value = isRemoteChannel('dictationSetOn', o.headless)
      // A server without a screen keeps no documents, whatever its table says.
      else if (key === 'docsAvailable') value = (desk || !o.headless) && (await handler()) === true
      else if (key === 'dictationTranscribe') value = await handler(args[0], whenClosed(res))
      else if (key === 'chatClose') value = await o.chat.close(String(args[0]), client)
      else if (key === 'docsPlaces' && !desk) {
        // Which places are document folders: the phone offers writes (favourite, share...) only inside those.
        const ps = await handler(...args)
        value = Array.isArray(ps)
          ? await Promise.all(
              ps.map(async (p: unknown) =>
                p && typeof p === 'object' ? { ...p, docs: await insideDocFolders({ below: [], within: [(p as { path?: unknown }).path] }, o.docFolders?.() ?? []) } : p
              )
            )
          : ps
      } else if (key === 'docOpen' && !desk) {
        value = await handler(...args)
        // Outside the document folders the phone may not write: it opens the file read-only, saying why.
        const f = value as { error?: unknown } | null
        if (f && typeof f === 'object' && !f.error && !(await insideDocFolders({ below: [args[0]], within: [] }, o.docFolders?.() ?? [])))
          value = { ...f, readOnly: true, notice: encodeError('docs.outside') }
      } else if (key === 'docWrite' && !desk) {
        // A phone's save never makes a document again where it was moved or trashed from (its push may be missed).
        value = await handler(args[0], args[1], args[2], true)
      } else if (key === 'docWatch') {
        value = await handler(...args)
        // Counted once the service took it. A device revoked meanwhile gives it back at once.
        if (o.devices.get(device.id)) watchDoc(device.id, args[0])
        else endDocWatches(device.id, new Map([[docKey(args[0]), 1]]))
      } else if (key === 'docUnwatch') {
        // A phone ends only what it watches itself: never the desktop's watch, nor another phone's.
        value = unwatchDoc(device.id, args[0]) ? await handler(...args) : undefined
      } else value = await handler(...args)
      // A published app's address is this machine's own loopback: it opens on the Mac only.
      if (key === 'projectItems') {
        const items = value as ProjectItems
        value = { ...items, apps: withoutUrls(items.apps) }
      } else if (key === 'appsList') value = withoutUrls(value as PublishedAppView[])
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: errorMessage(e) })
    } finally {
      await release?.()
    }
    sendJson(res, 200, { ok: true, value: encodeArgs(value) })
  }

  async function handlePush(req: http.IncomingMessage, res: http.ServerResponse, sub: string, push: NonNullable<BridgeOpts['push']>, device: { id: string }): Promise<void> {
    const method = req.method
    if (sub === 'key' && method === 'GET') return sendJson(res, 200, { publicKey: push.publicKey() })
    if (sub === 'subscription' && method === 'PUT') {
      const valid = validatePushTarget(still(req, await readBody(req, MAX_PAIR_BODY), device.id))
      if (!valid) return sendJson(res, 400, { error: encodeError('mobile.invalidSubscription') })
      push.subscribe(device.id, valid)
      return sendJson(res, 200, { ok: true })
    }
    if (sub === 'subscription' && method === 'DELETE') {
      push.unsubscribe(device.id)
      return sendJson(res, 200, { ok: true })
    }
    if (sub === 'when' && method === 'GET') return sendJson(res, 200, push.when(device.id))
    if (sub === 'when' && method === 'PUT') {
      const body = still(req, await readBody(req, MAX_PAIR_BODY), device.id) as { when?: unknown } | null
      const when = push.when(device.id).choices.find((c) => c === body?.when)
      if (!when) return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
      push.setWhen(device.id, when)
      return sendJson(res, 200, push.when(device.id))
    }
    if (sub === 'test' && method === 'POST') {
      try {
        await push.test(device.id)
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: errorMessage(e) })
      }
      return sendJson(res, 200, { ok: true })
    }
    sendJson(res, 405, { error: 'Method not allowed' })
  }

  /** `/api/upload` and `/api/upload/<id>`: see `chat/uploads.ts`. */
  async function handleUpload(req: http.IncomingMessage, res: http.ServerResponse, id: string | undefined, uploads: Uploads, device: string): Promise<void> {
    const method = req.method
    if (method !== 'POST' && !(id && (method === 'GET' || method === 'PUT' || method === 'DELETE'))) return sendJson(res, 405, { error: 'Method not allowed' })
    const none = (): void => sendJson(res, 404, { error: 'Not found' })
    try {
      if (method === 'POST') {
        if (id) return sendJson(res, 405, { error: 'Method not allowed' })
        const b = still(req, await readBody(req, MAX_PAIR_BODY), device) as { name?: unknown; size?: unknown } | null
        return sendJson(res, 200, await uploads.begin(device, { name: b?.name, size: b?.size }))
      }
      if (method === 'GET') {
        const r = uploads.at(device, id!)
        return r ? sendJson(res, 200, r) : none()
      }
      if (method === 'DELETE') return (await uploads.drop(device, id!)) ? sendJson(res, 200, { ok: true }) : none()
      const at = /\?at=(\d{1,10})$/.exec(req.url ?? '')
      if (!at) throw new HttpError(400, encodeError('mobile.badRequest'))
      if (Number(req.headers['content-length']) > UPLOAD_PIECE) throw new HttpError(413, encodeError('mobile.tooLarge'))
      const r = still(req, await uploads.append(device, id!, Number(at[1]), req), device)
      if (!r) return none()
      const { ok, ...where } = r
      sendJson(res, ok ? 200 : 409, where)
    } catch (e) {
      if (e instanceof HttpError) throw e
      // Without `Connection: close`: the phone, still sending, would see a broken connection and try again instead of reading why.
      readAway(req)
      if (!(e instanceof UploadRefused)) throw e
      sendJson(res, e.status, { error: e.message })
    }
  }

  // ---- auth (spec https pairing §6) ----

  const auth = o.auth ?? null
  const isFunnel = o.clientIpFrom === 'funnel'
  const limits = { ...FUNNEL_LIMITS, ...o.funnelLimits }
  /** Behind Funnel: the requests of each paired device, and the rooms of all others: for requests, the page's files and sockets without a hello. */
  const devicesIn = new Counter()
  const strangers = rooms(limits.strangers, limits.strangersEach)
  const files = rooms(limits.files, limits.files)
  const waiting = rooms(limits.strangers, limits.strangersEach)

  const netMemory = new NetMemory({ exec: o.netstat ?? execFileExec(NET_MEMORY_TIMEOUT_MS), most: limits.netMemory, part: limits.netMemoryPart })

  /** Whether a paired device was last seen at this address. */
  function isKnown(who: string): boolean {
    return o.devices.list().some((d) => d.lastSeenIp !== undefined && ipKey(d.lastSeenIp) === who)
  }

  /** Behind Funnel: strangers get no file while too much of the Mac's network memory is in use. Where a paired device was last seen it always comes. */
  async function mayHaveFile(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const ip = clientIp(req)
    return (ip !== null && isKnown(ipKey(ip))) || !(await netMemory.isFull(() => res.destroyed))
  }

  /** Whoever is where a paired device was last seen has a room apart: from elsewhere nobody can take a place there. */
  function rooms(all: number, each: number): Pick<Room, 'enter'> {
    const there = new Room(all, each)
    const elsewhere = new Room(all, each)
    return { enter: (who, cut) => (isKnown(who) ? there : elsewhere).enter(who, cut) }
  }
  // Without device auth the tokens are the only way in.
  const legacy = o.legacyTokens !== false || !auth
  const chains: Record<Via, Authenticator[]> = {
    // D30: a legacy bearer never works on the public listener; Tailscale headers are never read there (D13).
    public: auth ? [sessionAuthenticator(auth)] : [],
    tailnet: [...(legacy ? [legacyAuthenticator(o.devices)] : []), ...(auth ? [sessionAuthenticator(auth)] : [])],
    loopback: auth ? [sessionAuthenticator(auth)] : []
  }

  /**
   * The client IP on the public listener: exactly one valid address in the header that this edge sets over any incoming
   * one (Node joins repeated headers with a comma, so two are not valid). null = refused: without it every stranger
   * would count as one source, and as this machine.
   */
  function clientIp(req: http.IncomingMessage): string | null {
    const h = req.headers[isFunnel ? 'x-forwarded-for' : 'x-nisso-client-ip']
    if (typeof h !== 'string' || isIP(h) === 0) return null
    // Nobody on the internet has an address with a zone, though `isIP` takes one.
    return isFunnel && h.includes('%') ? null : h
  }

  /** Whether a public request asks for our address. The name is as the client sent it: Tailscale hands it on. */
  function asksForUs(req: http.IncomingMessage): boolean {
    if (!o.publicOrigin) return true
    const origin = o.publicOrigin()
    return origin !== null && req.headers.host?.toLowerCase() === new URL(origin).host
  }

  function tooMany(res: http.ServerResponse, retryAfterS: number): void {
    res.setHeader('Retry-After', String(Math.max(1, retryAfterS)))
    sendJson(res, 429, { error: encodeError('mobile.tooManyRequests') })
  }

  /** A 401 on the public listener also counts against the caller's IP (§6.8). */
  function unauthorized(res: http.ServerResponse, via: Via, ip: string | null, body: unknown = { error: UNAUTHORIZED_ERROR }): void {
    if (via === 'public' && auth && ip && auth.limiter.failed(ip)) auth.noteLimited(ip, 'too many 401')
    sendJson(res, 401, body)
  }

  /** Mac devices with a live socket hear about a new pairing at once (§6.3 step 4, D23). */
  function notifyPaired(d: { name: string; kind: string }, ip: string | null): void {
    for (const c of clients) if (c.kind === 'mac') sendRaw(c, { type: 'pairing.done', name: d.name, kind: d.kind, ...(ip ? { ip } : {}) })
  }

  async function handleAuth(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, via: Via, ip: string | null, principal: Principal | null, a: BridgeAuth): Promise<void> {
    const sub = pathname.slice('/api/auth/'.length)
    const post = req.method === 'POST'
    /** The source the public listener counts failures by; null on the tailnet (gate 1 passed, nothing is counted). */
    const source = via === 'public' && ip ? ipKey(ip) : null
    const refuse429 = (reason: string, retryAfterS: number): void => {
      if (ip) a.noteLimited(ip, reason)
      tooMany(res, retryAfterS)
    }
    const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
    if (sub === 'challenge') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(still(req, await readBody(req, MAX_PAIR_BODY)))
      // Not limited: a challenge stores nothing and proves nothing, and a limit here would tell known ids from unknown.
      return sendJson(res, 200, a.sessions.challenge(typeof b.deviceId === 'string' ? b.deviceId : ''))
    }
    if (sub === 'session') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(still(req, await readBody(req, MAX_PAIR_BODY)))
      // Counted and checked with no await in between, so parallel requests cannot slip past a limit.
      const known = source && typeof b.deviceId === 'string' && a.devices.keyInfo(b.deviceId) ? `${b.deviceId}|${source}` : null
      const wait = known ? a.limiter.over('device', known) : 0
      if (wait) return refuse429('sign-in', wait)
      // The tailnet listener is reached only through tailscale serve (gate 1 passed): its Host names the tailnet origin.
      const host = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : ''
      const alsoOrigin = via === 'tailnet' && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(host) ? `https://${host}` : null
      const g = a.sessions.session({ deviceId: b.deviceId, nonce: b.nonce, sig: b.sig, origin: b.origin, alsoOrigin })
      if (!g) {
        const reason = a.sessions.lastRefusal ?? 'refused'
        if (known && reason === 'signature') a.limiter.fail('device', known)
        // A source over its limit gets 429 for every refused try, whatever the id; a valid signature never gets here.
        const left = source ? Math.max(a.limiter.blocked(ip!), a.limiter.over('session', source)) : 0
        if (left) return refuse429('sign-in', left)
        if (source) a.limiter.fail('session', source)
        a.noteSessionFail(ip, reason)
        // One answer for unknown device, revoked, bad signature, stale or reused nonce (D10).
        return unauthorized(res, via, ip, { error: AUTH_REFUSED })
      }
      a.devices.touch(g.deviceId, via === 'public' && ip ? ip : undefined)
      a.noteSession(g.deviceId, ip)
      return sendJson(res, 200, g)
    }
    if (sub === 'pair') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(still(req, await readBody(req, MAX_PAIR_BODY)))
      const left = source ? a.limiter.over('pair', source) : 0
      if (left) return refuse429('pair', left)
      let r: ReturnType<DeviceStore['exchangeKey']>
      try {
        r = typeof b.code === 'string' && b.code ? o.devices.exchangeKey(b.code, { name: b.name, kind: b.kind, alg: b.alg, publicKey: b.publicKey, isPublic: via === 'public' }) : { ok: false, failures: 0 }
      } catch (e) {
        // The list could not be written. A guess is one all the same.
        if (source) a.limiter.fail('pair', source)
        throw e
      }
      if (!r.ok) {
        // The failure count only, never the code. Every try at first, then each 100th: a flood must not fill the log.
        if (r.failures > 0 && (r.failures <= 20 || r.failures % 100 === 0)) a.log?.append({ event: 'pair.fail', count: r.failures, ...(ip ? { ip } : {}) })
        if (source) {
          a.limiter.fail('pair', source)
          a.limiter.failed(ip!)
        }
        return sendJson(res, 400, { error: PAIR_ERROR })
      }
      a.log?.append({ event: 'pair', deviceId: r.device.id, name: r.device.name, kind: r.device.kind, ...(ip ? { ip } : {}) })
      notifyPaired(r.device, ip)
      return sendJson(res, 200, { deviceId: r.device.id })
    }
    // Everything below needs a principal.
    if (!principal) return unauthorized(res, via, ip)
    const admin = principal.scopes.has('admin')
    if (sub === 'pairing/start') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      // D27: a phone or view can never make a code.
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      // For the Mac's own view, which may do more than a phone: only such a view gets in by this code.
      const b = Number(req.headers['content-length']) > 0 ? obj(still(req, await readBody(req, MAX_PAIR_BODY), principal.deviceId)) : {}
      return sendJson(res, 200, o.devices.startPairing(b.view === true ? { desk: true } : {}))
    }
    if (sub === 'devices') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      return sendJson(res, 200, { devices: o.devices.list(), self: principal.deviceId })
    }
    if (sub === 'devices/revoke') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(still(req, await readBody(req, MAX_PAIR_BODY), principal.deviceId))
      const id = typeof b.id === 'string' ? b.id : ''
      // An admin revokes any device; anyone may revoke itself ("Unpair this phone").
      if (!admin && id !== principal.deviceId) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      const d = o.devices.get(id)
      if (!d || !o.devices.revoke(id)) return sendJson(res, 404, { error: 'Not found' })
      a.log?.append({ event: 'revoke', deviceId: d.id, name: d.name, kind: d.kind, ...(ip ? { ip } : {}), reason: id === principal.deviceId ? 'self' : 'admin' })
      return sendJson(res, 200, { ok: true })
    }
    if (sub === 'machine' && o.machineState) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      return sendJson(res, 200, await o.machineState())
    }
    if (sub === 'log') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      const n = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('limit') ?? 200)
      return sendJson(res, 200, { entries: a.log ? a.log.read(Number.isFinite(n) ? Math.min(1000, Math.max(1, Math.floor(n))) : 200) : [] })
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  // ---- published apps on the phone ----

  const tickets = createAppTickets({ now: o.appTicketClock })
  /** One dead ticket counts once per source and hour; 30 different ones still block the source (dead-tickets.ts). */
  const deadTickets = o.deadTickets ?? createDeadTicketMemory({ now: o.appTicketClock })

  /** `appTicket(slug)`: a ticket for the app's current version, for this device (not one session: the phone renews those). */
  async function handleAppTicket(req: http.IncomingMessage, res: http.ServerResponse, device: { id: string }, apps: NonNullable<BridgeOpts['apps']>): Promise<void> {
    const body = still(req, await readBody(req, MAX_PAIR_BODY), device.id) as { args?: unknown } | null
    const args = body && Array.isArray(body.args) ? (decodeArgs(body.args) as unknown[]) : null
    if (!args) return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
    const slug = typeof args[0] === 'string' && APP_SLUG.test(args[0]) ? args[0] : null
    const version = slug ? apps.currentVersion(slug) : null
    if (!slug || version === null) return sendJson(res, 200, { ok: false, error: encodeError('apps.gone') })
    const { ticket, expiresAt } = tickets.issue(device.id, slug, version)
    sendJson(res, 200, { ok: true, value: encodeArgs({ path: `/api/app/${ticket}/`, expiresAt }) })
  }

  /**
   * Whether the ticket's device may still sign in, asked at every use (not only through the `revoked` event): it is
   * paired, and has a key, or a 0.3.0 token while those still work. If not, its tickets end.
   */
  function ticketStands(t: AppTicket): boolean {
    const d = o.devices.get(t.deviceId)
    if (d && ((auth && o.devices.keyInfo(t.deviceId)) || (legacy && d.tokenHash))) return true
    tickets.endDevice(t.deviceId)
    return false
  }

  /**
   * `GET|HEAD|POST /api/app/<ticket>/<rest>` -> the apps server's `/apps/<slug>/v<version>/<rest>`: files and `_live`. The
   * ticket is the only authority (no bearer, no address, no header counts). What goes on is only what a request is made of.
   */
  function handleApp(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, via: Via, ip: string | null, apps: NonNullable<BridgeOpts['apps']>): void {
    const answer = (status: number, headers: Record<string, string> = {}): void => void res.writeHead(status, status === 204 ? headers : { ...headers, 'Content-Length': 0 }).end()
    const preflight = req.method === 'OPTIONS'
    if (!preflight && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') return answer(405, { Allow: 'GET, HEAD, POST' })
    const m = APP_PATH.exec(pathname)
    const t = m ? tickets.check(m[1]) : null
    if (!m || !t || !ticketStands(t)) {
      // A ticket never issued here counts like a refused sign-in: a source that keeps guessing is blocked. One that was
      // (a page open past its ticket, a revoked phone's) is only refused: else it would lock its phone out of every app.
      const asked = APP_TICKET_OF.exec(pathname)?.[1] ?? ''
      if (via === 'public' && auth && ip && !tickets.wasIssued(asked) && deadTickets.newGuess(ipKey(ip), asked) && auth.limiter.failed(ip)) auth.noteLimited(ip, 'too many app tickets')
      return answer(404)
    }
    // The page may connect to its own ticket's address, by the Host it was asked with (when that is a valid one). The
    // ticket passed `check`, so it is 43 base64url characters.
    const host = req.headers.host
    if (typeof host === 'string' && POLICY_HOST.test(host)) res.setHeader('Content-Security-Policy', appPageCsp(`${o.appScheme ?? 'https'}://${host}/api/app/${m[1]}/`, isDesk(t.deviceId) ? "'self'" : "'none'"))
    // Answered here, never passed on.
    if (preflight) return answer(204, APP_PREFLIGHT_HEADERS)
    const rest = appRest(m[2])
    const q = (req.url ?? '').indexOf('?')
    const search = q < 0 ? '' : (req.url ?? '').slice(q)
    if (rest === null || !/^(\?[\x21-\x7e]*)?$/.test(search)) return answer(404)
    const port = apps.port()
    if (port === null) return answer(503)
    const asked = { device: t.deviceId, res }
    underWay.add(asked)
    finished(res, () => underWay.delete(asked))
    const headers: http.OutgoingHttpHeaders = { host: `${HOST}:${port}` }
    for (const name of ['accept', 'content-type', 'content-length'] as const) if (req.headers[name]) headers[name] = req.headers[name]
    const up = http.request({ host: HOST, port, path: `/apps/${t.slug}/v${t.version}/${rest}${search}`, method: req.method, headers }, (r) => {
      // Only the status, the type and the length come back; the bridge's own headers (set before) go with them.
      const out: http.OutgoingHttpHeaders = { 'Content-Type': r.headers['content-type'] ?? 'application/octet-stream' }
      if (r.headers['content-length'] !== undefined) out['Content-Length'] = r.headers['content-length']
      res.writeHead(r.statusCode ?? 502, out)
      r.on('error', () => res.destroy()).pipe(res)
    })
    up.on('error', () => (res.headersSent || res.destroyed ? res.destroy() : answer(502)))
    res.on('close', () => up.destroy())
    req.pipe(up)
  }

  /** What paired devices ask for at the moment (the RPCs and the push routes): it ends when they are revoked. */
  const underWay = new Set<{ device: string; res: http.ServerResponse }>()

  /** The scope a route needs (§6.6); null for a route that is not one of them. */
  function routeScope(pathname: string): Scope | null {
    if (pathname === '/api/home' || pathname === '/api/widget' || pathname === '/api/events' || /^\/api\/rpc\//.test(pathname) || /^\/api\/push\//.test(pathname) || /^\/api\/upload(\/|$)/.test(pathname)) return 'remote'
    if (pathname === '/api/sync' || pathname.startsWith('/api/sync/')) return 'sync'
    return null
  }

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, via: Via): Promise<void> {
    const ip = via === 'public' ? clientIp(req) : null
    // Gate P1 (public): a source with too many 401s gets 429 for 10 minutes, but a paired device behind the same address
    // still signs in (the two sign-in routes judge for themselves) and its live session works.
    if (via === 'public' && auth && ip && pathname !== '/api/auth/challenge' && pathname !== '/api/auth/session') {
      const left = auth.limiter.blocked(ip)
      if (left && !authenticate(chains.public, req, via)) return tooMany(res, left)
    }
    // D33: open on every listener; says only that Nisso runs here, which machine it is and which calls it takes.
    if (pathname === '/api/ping' && auth) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' })
      return sendJson(res, 200, { nisso: true, id: auth.id, api: BRIDGE_API })
    }
    // Gate 1 (tailnet): the request came through tailscale serve from the Mac owner's login.
    if (via === 'tailnet' && !tailscaleOk(req)) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
    if (via !== 'tailnet' && !auth) return sendJson(res, 404, { error: 'Not found' })
    // Gate 2: who is calling (null = nobody yet).
    const principal = authenticate(chains[via], req, via)
    const need = routeScope(pathname)
    if (o.sync && need === 'sync') {
      if (via === 'public') {
        if (!principal) return unauthorized(res, via, ip)
        if (!principal.scopes.has('sync')) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
        // §6.7: the hub also checks the sync token and that its macId is this device's machine id.
        // It reads the body itself, so it asks itself whether the Mac is still paired then.
        const gone = (): boolean => isEnded.get(req)?.() === true || !principal.deviceId || !o.devices.get(principal.deviceId)
        if (await o.sync(req, res, pathname, { ...principal, gone })) return
      } else if (await o.sync(req, res, pathname)) return
    }
    // A guest: the home answers (it checks the device token or session as today). /api/auth/* travels too (§8.6).
    if (via === 'tailnet' && o.proxy?.active()) return o.proxy.http(req, res)
    // Before the bearer gate: the ticket in the path is the authority.
    if (APP_ROUTE.test(pathname)) return o.apps ? handleApp(req, res, pathname, via, ip, o.apps) : void res.writeHead(404, { 'Content-Length': 0 }).end()
    if (auth && pathname.startsWith('/api/auth/')) return handleAuth(req, res, pathname, via, ip, principal, auth)
    if (pathname === '/api/pair' && via === 'tailnet') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      return handlePair(req, res)
    }
    if (!principal) return unauthorized(res, via, ip)
    // Gate 3: the route's scope.
    if (need && !principal.scopes.has(need)) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
    const device = { id: principal.deviceId ?? principal.id }
    if (via === 'public' && ip && principal.deviceId) o.devices.touch(principal.deviceId, ip)
    if (pathname === '/api/home' && o.homeState) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      const st = o.homeState()
      return st ? sendJson(res, 200, st) : sendJson(res, 404, { error: 'Not found' })
    }
    if (pathname === '/api/widget') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      // A name is read from a file: once for each bot.
      const names = new Map<string, string>()
      const nameOf = (id: string): string => {
        const name = names.get(id) ?? (o.botName ?? botLabel)(id)
        names.set(id, name)
        return name
      }
      return sendJson(res, 200, widgetList(o.snapshot().inbox as InboxItem[], Math.floor(Date.now() / 1000), nameOf, undefined, tMain))
    }
    const asked = { device: device.id, res }
    underWay.add(asked)
    finished(res, () => underWay.delete(asked))
    const m = /^\/api\/rpc\/([A-Za-z0-9_]+)$/.exec(pathname)
    if (m) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      return handleRpc(req, res, m[1], device)
    }
    const pm = /^\/api\/push\/(key|subscription|test|when)$/.exec(pathname)
    if (pm && o.push) return handlePush(req, res, pm[1], o.push, device)
    const um = /^\/api\/upload(?:\/([0-9a-f]{32}))?$/.exec(pathname)
    if (um && o.uploads) return handleUpload(req, res, um[1], o.uploads, device.id)
    sendJson(res, 404, { error: 'Not found' })
  }

  const handler = (via: Via) => (req: http.IncomingMessage, res: http.ServerResponse) => {
    const pathname = (req.url ?? '/').split('?')[0]
    // Set first, so that whatever answers (a refusal too) answers with them.
    const isApp = APP_ROUTE.test(pathname)
    if (isApp) for (const [k, v] of Object.entries(APP_PAGE_HEADERS)) res.setHeader(k, v)
    if (via === 'public' && !clientIp(req)) {
      res.setHeader('Connection', 'close')
      return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
    }
    // The page of a published app has an opaque origin, so its POSTs always look cross-site: for it only the Host counts
    // (a page of this Mac by a rebound name). It needs a ticket all the same.
    if (via === 'tailnet' && foreignRequest(isApp ? { method: 'GET', headers: req.headers } : req, false)) {
      res.setHeader('Connection', 'close')
      return sendJson(res, 403, { error: FORBIDDEN_ERROR })
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      handleApi(req, res, pathname, via).catch((e) => {
        if (res.headersSent) return void res.destroy()
        if (e instanceof HttpError) {
          res.setHeader('Connection', 'close')
          return sendJson(res, e.status, { error: e.message })
        }
        if (via !== 'public') return sendJson(res, 500, { error: errorMessage(e) })
        // Whoever hung up, or was cut off, is no error. What an error says, as the path of a file, is for this machine alone.
        if (req.socket.destroyed) return
        console.error('[mobile] public request:', e)
        sendJson(res, 500, { error: encodeError('mobile.genericError') })
      })
      return
    }
    // D29: the static shell is public (the open app code, no data; strict CSP).
    serveStatic(req, res, via).catch(() => res.destroy())
  }
  const server = http.createServer(handler('tailnet'))

  // ---- events ----

  interface Client {
    ws: WebSocket
    deviceId: string | null
    /** The device's kind ('mac' sockets hear about new pairings). */
    kind: string | null
    via: Via
    /** Public listener: the source a pending hello is counted by. */
    ip: string | null
    /** The session token of its last hello; null = a legacy token (no expiry). */
    token: string | null
    visible: boolean
    alive: boolean
  }
  /** Every open socket, hello or not (for the heartbeat). */
  const sockets = new Set<Client>()
  /** Sockets that said a valid hello: these get pushes and count for anyVisible. */
  const clients = new Set<Client>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE })

  const sendRaw = (c: Client, payload: unknown) => {
    if (c.ws.readyState !== c.ws.OPEN) return
    try {
      c.ws.send(JSON.stringify(payload))
    } catch {
      /* a broken socket closes itself */
    }
  }
  const send = (c: Client, channel: string, args: unknown[]) => sendRaw(c, { channel, args: encodeArgs(args) })

  /**
   * A phone can have more than one socket (the iPhone app's native chat beside its phone page in a WebView); its chat
   * claims are the device's. They stay while one of its sockets still shows the phone to its user. The Mac app's own view
   * keeps them behind another window too, as the Mac's window does: its chats go on there.
   */
  const deviceStillVisible = (deviceId: string) => [...clients].some((c) => c.deviceId === deviceId && (c.visible || isDesk(deviceId)))

  /**
   * The phone's last socket closed: release its chat claims and terminal attachments. A hidden phone keeps its
   * attachments (it releases only its chats): it renders nothing while hidden and its open terminal must keep
   * streaming when it shows again without a reconnect.
   */
  const clientGone = (deviceId: string) => {
    safe('clientGone', () => o.chat.clientGone(`device:${deviceId}`))
  }

  /** Drops a socket from the live set; idempotent. Releases the phone's chat claims if no visible socket of it is left. */
  const drop = (c: Client) => {
    sockets.delete(c)
    if (!clients.delete(c) || !c.deviceId) return
    // Another visible socket of the same phone keeps its sessions; a hidden one does not.
    const id = c.deviceId
    if (!deviceStillVisible(id)) clientGone(id)
    // Its documents stay watched while any socket of it is left, hidden or not (a hidden page still holds them open).
    if (![...clients].some((x) => x.deviceId === id)) endDocWatches(id)
  }

  /** The hello's token: a session on every listener; a legacy token on the tailnet only (D30). Needs the remote scope. */
  function helloPrincipal(token: string, via: Via): Principal | null {
    const p = (auth ? tokenPrincipal(auth, token, via) : null) ?? (legacy ? legacyPrincipal(o.devices, token, via) : null)
    return p && p.scopes.has('remote') ? p : null
  }

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage, via: Via = 'tailnet') => {
    const c: Client = { ws, deviceId: null, kind: null, via, ip: via === 'public' ? clientIp(req) : null, token: null, visible: false, alive: true }
    sockets.add(c)
    const place = isFunnel && c.ip ? waiting.enter(ipKey(c.ip), () => (drop(c), ws.terminate())) : null
    const timer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'hello timeout'), helloTimeoutMs)

    ws.on('pong', () => {
      c.alive = true
    })

    ws.on('message', (data) => {
      // Ended by us; what it still says before it has gone counts for nothing.
      if (!sockets.has(c)) return
      c.alive = true
      safe('ws message', () => {
        let msg: { type?: unknown; token?: unknown; visible?: unknown }
        try {
          msg = JSON.parse(String(data))
        } catch {
          msg = {}
        }
        if (!c.deviceId) {
          const p = msg.type === 'hello' && typeof msg.token === 'string' ? helloPrincipal(msg.token, c.via) : null
          if (!p || !p.deviceId) {
            clearTimeout(timer)
            if (c.ip && auth?.limiter.failed(c.ip)) auth.noteLimited(c.ip, 'too many 401')
            ws.close(CLOSE_UNAUTHORIZED, 'unauthorized')
            return
          }
          clearTimeout(timer)
          place?.leave()
          c.deviceId = p.deviceId
          c.token = p.expiresAt === undefined ? null : String(msg.token)
          c.kind = o.devices.get(p.deviceId)?.kind ?? null
          c.visible = msg.visible === true
          clients.add(c)
          if (isFunnel && c.via === 'public') {
            // The oldest goes: it may well be one whose other end is long gone.
            const theirs = [...clients].filter((x) => x.via === 'public' && x.deviceId === c.deviceId)
            for (const old of theirs.slice(0, Math.max(0, theirs.length - limits.sockets))) endClient(old, 'too many', CLOSE_POLICY)
          }
          // The phone reports its link 'up' only on this: by then this socket counts for its device, so a
          // late close of its previous socket no longer releases the chats it reopens.
          sendRaw(c, { type: 'ready' })
          const snap = o.snapshot()
          // It is asked for: a promise sent as it is would arrive as an empty state.
          if (snap.conn instanceof Promise) void snap.conn.then((conn) => send(c, 'conn', [conn])).catch(() => undefined)
          else send(c, 'conn', [snap.conn])
          send(c, 'inboxChanged', [snap.inbox])
          return
        }
        if (msg.type === 'hello' && typeof msg.token === 'string') {
          // A renewed session on the same socket: it lives on. Anything else changes nothing (the old session ends it).
          const p = helloPrincipal(msg.token, c.via)
          if (p?.deviceId === c.deviceId && p.expiresAt !== undefined) c.token = msg.token
          return
        }
        if (msg.type === 'visibility') {
          c.visible = msg.visible === true
          // Only when the whole phone is hidden: a WebView under the native screens must not close the native chat.
          if (!c.visible && !deviceStillVisible(c.deviceId)) clientGone(c.deviceId)
        }
      })
    })

    ws.on('close', () => {
      clearTimeout(timer)
      place?.leave()
      drop(c)
    })
    ws.on('error', () => {
      /* close follows */
    })
  })

  // Heartbeat: a protocol ping for liveness (the browser answers it), plus an app-level ping the
  // phone's JS can see (browsers hide WS pings) so its watchdog knows the Mac is still there.
  const heartbeat = setInterval(() => {
    // A revoke made by another process (the CLI) and a session that ran out end their sockets here, with no request.
    safe('device refresh', () => o.devices.refresh())
    for (const c of [...clients]) {
      if (!(c.token ? auth?.sessions.verify(c.token) : o.devices.get(c.deviceId!))) endClient(c, 'session ended')
    }
    // A watch taken over HTTP by a device with no socket (or whose socket was gone before the answer) has no close to end
    // it: it ends at the second heartbeat that finds the device without one.
    for (const id of [...docWatches.keys()]) {
      if ([...clients].some((c) => c.deviceId === id)) docOrphans.delete(id)
      else if (docOrphans.has(id) || !o.devices.get(id)) endDocWatches(id)
      else docOrphans.add(id)
    }
    for (const c of [...sockets]) {
      safe('heartbeat', () => {
        if (!c.alive) {
          // Missed the last pong: half-open. terminate() fires 'close', which runs drop().
          c.ws.terminate()
          return
        }
        c.alive = false
        if (c.ws.readyState !== c.ws.OPEN) return
        c.ws.ping()
        if (c.deviceId) sendRaw(c, { type: 'ping' })
      })
    }
  }, heartbeatMs)
  heartbeat.unref?.()

  const onUpgrade = (via: Via) => (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? '/').split('?')[0]
    const reject = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
    }
    if (via === 'public' && !asksForUs(req)) return reject('404 Not Found')
    if (via === 'public' && isFunnel && !clientIp(req)) return reject('400 Bad Request')
    if (pathname !== '/api/events') return reject('404 Not Found')
    if (via === 'public') {
      if (!auth) return reject('404 Not Found')
      const ip = clientIp(req)
      if (!ip) return reject('400 Bad Request')
      // Not refused for a blocked source: the hello is judged by its token. Waiting hellos are what is limited (behind
      // Funnel by a Room, once it is a socket).
      if (!isFunnel) {
        const source = ipKey(ip)
        const pending = [...sockets].filter((c) => !c.deviceId && c.ip)
        if (pending.filter((c) => ipKey(c.ip!) === source).length >= MAX_PENDING_WS) return reject('429 Too Many Requests')
        if (pending.length >= MAX_PENDING_WS_ALL) pending[0].ws.terminate()
      }
      // D44: a browser's socket must come from one of our own origins (no cookies are used anyway).
      const origin = req.headers.origin
      if (typeof origin === 'string' && !auth.origins().includes(origin)) return reject('403 Forbidden')
    } else {
      if (foreignRequest(req, true) || !tailscaleOk(req)) return reject('403 Forbidden')
      if (o.proxy?.active()) return o.proxy.upgrade(req, socket, head)
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, via))
  }
  server.on('upgrade', onUpgrade('tailnet'))

  const removeSink = o.broadcaster.addSink((channel, args) => {
    const deskKey = DESK_PUSH_KEY_BY_CHANNEL.get(channel)
    if (deskKey) {
      for (const c of clients) if (isDesk(c.deviceId)) send(c, deskKey, args)
      return
    }
    const key = PUSH_KEY_BY_CHANNEL.get(channel)
    if (!key) return
    // A document's text and who works on it go only to the devices that have it open.
    const isDoc = key === 'docChanged' || key === 'docPresence'
    const doc = isDoc ? (args[0] as { path?: unknown } | undefined)?.path : undefined
    for (const c of clients) if (!isDoc || (typeof doc === 'string' && watchesDoc(c.deviceId, doc))) send(c, key, args)
  })

  /** Stops pushes at once; gives the phone a moment to read the code, then kills the socket even if the close never completes. */
  function endClient(c: Client, reason: string, code = CLOSE_UNAUTHORIZED): void {
    drop(c)
    const timer = setTimeout(() => c.ws.terminate(), revokeGraceMs)
    timer.unref?.()
    c.ws.once('close', () => clearTimeout(timer))
    safe('end socket', () => c.ws.close(code, reason))
  }
  const onRevoked = (id: string) => {
    tickets.endDevice(id)
    for (const r of [...underWay]) if (r.device === id) r.res.req.socket.destroy()
    for (const c of [...sockets]) if (c.deviceId === id) endClient(c, 'revoked')
    endDocWatches(id)
  }
  o.devices.on('revoked', onRevoked)

  const dispose = () => {
    clearInterval(heartbeat)
    removeSink()
    o.devices.off('revoked', onRevoked)
    for (const id of [...docWatches.keys()]) endDocWatches(id)
  }

  const listen = (srv: http.Server, port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(port, HOST, () => {
        srv.off('error', reject)
        const addr = srv.address()
        resolve(typeof addr === 'object' && addr ? addr.port : port)
      })
    })
  const closeServer = (srv: http.Server): Promise<void> =>
    new Promise<void>((done) => {
      srv.close(() => done())
      srv.closeAllConnections()
    })

  // ---- the public listener ----

  /** Behind Funnel: counts this request until it is over, and ends it when it takes too long. False: it was refused. */
  function admit(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const ip = clientIp(req)
    if (!ip) return true // which is refused at once
    // A reset: what is still to be sent is dropped at once. Else the system keeps it until tailscaled has read it.
    const cut = (): void => void req.socket.resetAndDestroy()
    const isApi = /^\/api(\/|$)/.test((req.url ?? '/').split('?')[0])
    const device = isApi ? authenticate(chains.public, req, 'public')?.id : undefined
    if (device !== undefined && devicesIn.of(device) >= limits.requests) {
      res.setHeader('Connection', 'close')
      tooMany(res, 1)
      return false
    }
    let leave: () => void
    if (device !== undefined) leave = devicesIn.add(device)
    else {
      const place = (isApi ? strangers : files).enter(ipKey(ip), cut)
      leave = place.leave
      // It took what was written last: a file goes out piece by piece.
      res.on('drain', place.moved)
    }
    // Also for a body that nobody wants: Node reads that to its end after the answer.
    const slow = device === undefined ? setTimeout(() => req.complete || cut(), limits.strangerBodyMs) : undefined
    slow?.unref()
    // While the answer is still being made there is nothing to read.
    res.setTimeout(limits.idleMs, () => res.headersSent && cut())
    let parts = 2
    const part = (): void => {
      if (--parts > 0) return
      clearTimeout(slow)
      leave()
    }
    finished(req, part)
    finished(res, part)
    return true
  }

  let publicDoor: PublicDoor | null = null
  let closed = false
  /** Raised by every `closePublic`: an opening that began before it must not outlive it. */
  let closes = 0

  async function openPublic(port: number): Promise<number> {
    if (!auth) throw new Error('The public listener needs device auth')
    const before = closes
    while (publicDoor?.closing) await publicDoor.closing
    if (closed) throw new Error('The bridge is closed')
    if (closes !== before) throw new Error('The public listener was closed while it opened')
    if (publicDoor) throw new Error('The public listener is open')
    const srv = isFunnel
      ? http.createServer({ headersTimeout: limits.headersMs, requestTimeout: limits.requestMs, connectionsCheckingInterval: Math.min(5000, limits.headersMs) })
      : http.createServer()
    if (isFunnel) srv.maxConnections = limits.connections
    const door: PublicDoor = { server: srv, connections: new Set(), opening: listen(srv, port), port: null, closing: null, drops: 0 }
    publicDoor = door
    const serve = handler('public')
    srv.on('connection', (s) => {
      door.connections.add(s)
      s.once('close', () => door.connections.delete(s))
    })
    srv.on('request', (req, res) => {
      // `close` also ends a body that would still come.
      if (!asksForUs(req)) return void res.writeHead(404, { Connection: 'close', 'Content-Length': 0 }).end()
      const { drops } = door
      isEnded.set(req, () => door.closing !== null || door.drops !== drops)
      if (isFunnel) pace(res)
      if (!isFunnel || admit(req, res)) serve(req, res)
    })
    srv.on('upgrade', onUpgrade('public'))
    try {
      door.port = await door.opening
    } catch (e) {
      if (publicDoor === door) publicDoor = null
      throw e
    }
    srv.on('error', (e) => console.error('[mobile] public listener:', e))
    if (door.closing) {
      await door.closing
      throw new Error('The public listener was closed while it opened')
    }
    return door.port
  }

  function closePublic(): Promise<void> {
    closes++
    const door = publicDoor
    if (!door) return Promise.resolve()
    return (door.closing ??= shut(door))
  }

  const endPublicSockets = (): void => {
    for (const c of [...sockets]) if (c.via === 'public') endClient(c, 'closed', CLOSE_AWAY)
  }

  function dropPublic(): void {
    if (!publicDoor || publicDoor.closing) return
    publicDoor.drops++
    endPublicSockets()
    publicDoor.server.closeAllConnections()
  }

  async function shut(door: PublicDoor): Promise<void> {
    try {
      // A `close` before the server listens ends that too, but tells nobody who waits for it.
      await door.opening
      // Node calls a server closed before the requests there hear that they were cut off: that comes with their socket's end.
      const ends = [...door.connections].map((s) => new Promise((r) => s.once('close', r)))
      const gone = Promise.all([closeServer(door.server), ...ends])
      endPublicSockets()
      await gone
    } catch {
      /* it never listened; openPublic says why */
    } finally {
      if (publicDoor === door) publicDoor = null
    }
  }

  return (async (): Promise<Bridge> => {
    let port: number
    try {
      port = await listen(server, o.port)
      if (auth && o.publicPort != null) await openPublic(o.publicPort)
    } catch (e) {
      dispose()
      if (server.listening) await closeServer(server)
      throw e
    }
    return {
      port,
      get publicPort() {
        return publicDoor?.closing ? null : (publicDoor?.port ?? null)
      },
      openPublic,
      closePublic,
      dropPublic,
      anyVisible: () => [...clients].some((c) => c.visible),
      visibleDeviceIds: () => new Set([...clients].filter((c) => c.visible && c.deviceId).map((c) => c.deviceId!)),
      close: async () => {
        closed = true
        dispose()
        for (const ws of wss.clients) ws.terminate()
        wss.close()
        await Promise.all([closeServer(server), closePublic()])
      }
    }
  })()
}
