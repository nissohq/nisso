// HTTP/WebSocket bridge for the paired phone. Two loopback listeners (spec https pairing §6.6, D13):
// - tailnet (always): reached through `tailscale serve`. Gates: Tailscale owner header, then a legacy device token or a
//   device session, remote policy, handler (0.3.0 behaviour unchanged).
// - public (only with `publicPort`): reached only through the edge (Caddy), which names the client IP (a request without
//   it is refused). Gates: failures counted by source, device session (never a legacy token, never a Tailscale header), scope for the route, remote policy, handler.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Broadcaster } from '../broadcast'
import type { ChatService } from '../chat/service'
import type { Handlers } from '../ipc'
import { IPC } from '../../shared/ipc'
import { foreignRequest } from '../web-guard'
import type { ProjectItems } from '../../shared/projects'
import { PUSH_CHANNELS, decodeArgs, encodeArgs, isRemoteChannel } from '../../shared/remote'
import type { PushSubscriptionData } from '../../shared/mobile'
import type { DeviceStore } from './devices'
import { validateSubscription } from './push'
import { SECRET_METHODS } from '../../shared/chat'
import { encodeError } from '../../shared/i18n/errors'


import type { GuestProxy } from './proxy'
import { ipKey } from '../../core/auth/rate-limit'
import { authenticate, type Authenticator, type Principal, type Scope, type Via } from '../../core/auth/types'
import { legacyAuthenticator, legacyPrincipal, sessionAuthenticator, tokenPrincipal, type BridgeAuth } from './auth'

export interface BridgeOpts {
  handlers: Handlers
  devices: DeviceStore
  broadcaster: Broadcaster
  chat: Pick<ChatService, 'open' | 'close' | 'create' | 'clientGone' | 'pendingMethod'>
  snapshot: () => { conn: unknown; inbox: unknown }
  staticDir: string
  ownerLogin: () => string | null
  devMode: boolean
  port: number
  /** Time allowed for the WS hello (default 5 s; tests pass a few ms). */
  helloTimeoutMs?: number
  /** WS heartbeat period (default 20 s): a socket that misses one pong is terminated. */
  heartbeatMs?: number
  /** How long a revoked socket gets to take its 4401 close before it is terminated (default 1 s). */
  revokeGraceMs?: number
  /** 30: `GET /api/home` (gate 1 + device token): this machine's view of the home; absent = 404. */
  homeState?: () => { home: string; generation: number; url: string } | null
  /** 30: a guest forwards `/api/*` and `/api/events` to the home (after its own gate 1). A home has none. */
  proxy?: GuestProxy | null
  /**
   * Spec 2026-12-12: the sync hub's `/api/sync/*` routes (the VPS in shared mode), after gate 1; they check the sync
   * token themselves (no device token). Resolves false for a path that is not one of them.
   */
  sync?: ((req: http.IncomingMessage, res: http.ServerResponse, pathname: string, principal?: Principal | null) => Promise<boolean>) | null
  /**
   * Spec https pairing §6: device keys, sessions, the audit log and `/api/ping` + `/api/auth/*`. Without it (the Mac's
   * own bridge) only 0.3.0's legacy tokens work and there is no public listener.
   */
  auth?: BridgeAuth | null
  /** The public listener's port (the edge's upstream, 47805); null/absent = no public listener. Needs `auth`. */
  publicPort?: number | null
  /**
   * Spec https pairing phase 5, the cutover: false refuses 0.3.0's long-lived phone tokens on the tailnet too (every
   * device then proves its key). Default true: 0.3.0 installs are unchanged.
   */
  legacyTokens?: boolean
  /** Web Push for the phone; without it the /api/push routes are 404. */
  push?: {
    publicKey(): string
    subscribe(deviceId: string, sub: PushSubscriptionData): void
    unsubscribe(deviceId: string): void
    test(deviceId: string): Promise<void>
  }
}

export interface Bridge {
  port: number
  /** The public listener's port, or null. */
  publicPort: number | null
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

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/** IPC channel value -> IPC key, for the channels the phone receives. */
const PUSH_KEY_BY_CHANNEL = new Map<string, string>(
  Object.values(PUSH_CHANNELS).map((key) => [(IPC as Record<string, string>)[key], key])
)

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(data)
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

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

const DENIED = encodeError('mobile.macOnly')

/** The phone may toggle a messaging platform, never write or clear its env keys. */
function remoteUpdatePlatformOk(args: unknown[]): boolean {
  const u = args[1]
  if (!u || typeof u !== 'object') return true
  return !('env' in u) && !('clearEnv' in u)
}

/**
 * Language, Your name and the document folders change on the Mac only; the frozen tool-alias slug never changes
 * through prefs at all (refused here too); other app prefs are fine from the phone.
 */
export const MAC_ONLY_PREFS = ['language', 'ownerName', 'documentRoots', 'toolAliasSlug', 'theme']
/** False when the patch in args[0] touches any of the Mac-only keys. */
function remotePatchOk(args: unknown[], macOnly: readonly string[]): boolean {
  const p = args[0]
  if (!p || typeof p !== 'object') return true
  return !macOnly.some((k) => k in p)
}
const remoteSetAppPrefsOk = (args: unknown[]): boolean => remotePatchOk(args, MAC_ONLY_PREFS)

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

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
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
    res.writeHead(200, headers)
    if (req.method === 'HEAD') return void res.end()
    fs.createReadStream(real)
      .on('error', () => res.destroy())
      .pipe(res)
  }

  // ---- api ----

  async function handlePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = (await readBody(req, MAX_PAIR_BODY)) as { code?: unknown; name?: unknown } | null
    const code = body && typeof body.code === 'string' ? body.code : ''
    const name = body && typeof body.name === 'string' ? body.name : ''
    const r = code ? o.devices.exchange(code, name) : null
    if (!r) return sendJson(res, 400, { error: PAIR_ERROR })
    sendJson(res, 200, r)
  }

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse, key: string, device: { id: string }): Promise<void> {
    // Gate 2 (the device principal with the remote scope) already ran.
    // Gate 3: remote policy.
    if (!isRemoteChannel(key)) return sendJson(res, 403, { error: DENIED })
    // Gate 4: a handler exists.
    const channel = own(IPC, key) ? (IPC as Record<string, string>)[key] : undefined
    const handler = channel && own(o.handlers, channel) ? o.handlers[channel] : undefined
    if (!handler) return sendJson(res, 404, { error: 'Not found' })

    const body = (await readBody(req, MAX_RPC_BODY)) as { args?: unknown } | null
    const rawArgs = body && Array.isArray(body.args) ? body.args : null
    if (!rawArgs) return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
    const args = decodeArgs(rawArgs) as unknown[]
    const client = `device:${device.id}`
    // Env-key writes stay on the Mac (the renderer hides them; this closes the bridge path). Toggling `enabled` is fine.
    if (key === 'adminUpdatePlatform' && !remoteUpdatePlatformOk(args)) return sendJson(res, 403, { error: DENIED })
    // Language, owner name and folders stay on the Mac (the phone shows them read-only; this closes the bridge path).
    if (key === 'setAppPrefs' && !remoteSetAppPrefsOk(args)) return sendJson(res, 403, { error: DENIED })
    // Passwords stay on the Mac: the phone may not answer a sudo/secret prompt (not even with a decline).
    if (key === 'chatRespond' && SECRET_METHODS.has(o.chat.pendingMethod(String(args[0])) ?? '')) return sendJson(res, 403, { error: DENIED })

    let value: unknown
    try {
      if (key === 'chatOpen') value = await o.chat.open(String(args[0]), str(args[1]) ?? 'default', client)
      else if (key === 'chatCreate')
        value = await o.chat.create(str(args[0]) ?? 'default', str(args[1]), str(args[2]), str(args[3]), client, ...(str(args[4]) ? [{ projectId: str(args[4]) }] : []))
      else if (key === 'chatClose') value = await o.chat.close(String(args[0]), client)
      else value = await handler(...args)
      // A published app's address is this machine's own loopback: it opens on the Mac only.
      if (key === 'projectItems') {
        const items = value as ProjectItems
        value = { ...items, apps: items.apps.map((a) => ({ ...a, url: null })) }
      }
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: errorMessage(e) })
    }
    sendJson(res, 200, { ok: true, value: encodeArgs(value) })
  }

  async function handlePush(req: http.IncomingMessage, res: http.ServerResponse, sub: string, push: NonNullable<BridgeOpts['push']>, device: { id: string }): Promise<void> {
    const method = req.method
    if (sub === 'key' && method === 'GET') return sendJson(res, 200, { publicKey: push.publicKey() })
    if (sub === 'subscription' && method === 'PUT') {
      const valid = validateSubscription(await readBody(req, MAX_PAIR_BODY))
      if (!valid) return sendJson(res, 400, { error: encodeError('mobile.invalidSubscription') })
      push.subscribe(device.id, valid)
      return sendJson(res, 200, { ok: true })
    }
    if (sub === 'subscription' && method === 'DELETE') {
      push.unsubscribe(device.id)
      return sendJson(res, 200, { ok: true })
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

  // ---- auth (spec https pairing §6) ----

  const auth = o.auth ?? null
  // Without device auth (the Mac's own bridge) the tokens are the only way in.
  const legacy = o.legacyTokens !== false || !auth
  const chains: Record<Via, Authenticator[]> = {
    // D30: a legacy bearer never works on the public listener; Tailscale headers are never read there (D13).
    public: auth ? [sessionAuthenticator(auth)] : [],
    tailnet: [...(legacy ? [legacyAuthenticator(o.devices)] : []), ...(auth ? [sessionAuthenticator(auth)] : [])],
    loopback: auth ? [sessionAuthenticator(auth)] : []
  }

  /**
   * The client IP on the public listener: exactly one valid X-Nisso-Client-IP, which the edge sets over any incoming
   * one (Node joins repeated headers with a comma, so two are not valid). null = refused: without it every stranger
   * would count as one source, and as this machine.
   */
  function clientIp(req: http.IncomingMessage): string | null {
    const h = req.headers['x-nisso-client-ip']
    return typeof h === 'string' && isIP(h) !== 0 ? h : null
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
      const b = obj(await readBody(req, MAX_PAIR_BODY))
      // Not limited: a challenge stores nothing and proves nothing, and a limit here would tell known ids from unknown.
      return sendJson(res, 200, a.sessions.challenge(typeof b.deviceId === 'string' ? b.deviceId : ''))
    }
    if (sub === 'session') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(await readBody(req, MAX_PAIR_BODY))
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
      const b = obj(await readBody(req, MAX_PAIR_BODY))
      const left = source ? a.limiter.over('pair', source) : 0
      if (left) return refuse429('pair', left)
      const r = typeof b.code === 'string' && b.code ? o.devices.exchangeKey(b.code, { name: b.name, kind: b.kind, alg: b.alg, publicKey: b.publicKey }) : { ok: false as const, failures: 0 }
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
      return sendJson(res, 200, o.devices.startPairing())
    }
    if (sub === 'devices') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      return sendJson(res, 200, { devices: o.devices.list(), self: principal.deviceId })
    }
    if (sub === 'devices/revoke') {
      if (!post) return sendJson(res, 405, { error: 'Method not allowed' })
      const b = obj(await readBody(req, MAX_PAIR_BODY))
      const id = typeof b.id === 'string' ? b.id : ''
      // An admin revokes any device; anyone may revoke itself ("Unpair this phone").
      if (!admin && id !== principal.deviceId) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      const d = o.devices.get(id)
      if (!d || !o.devices.revoke(id)) return sendJson(res, 404, { error: 'Not found' })
      a.log?.append({ event: 'revoke', deviceId: d.id, name: d.name, kind: d.kind, ...(ip ? { ip } : {}), reason: id === principal.deviceId ? 'self' : 'admin' })
      return sendJson(res, 200, { ok: true })
    }
    if (sub === 'log') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (!admin) return sendJson(res, 403, { error: FORBIDDEN_ERROR })
      const n = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('limit') ?? 200)
      return sendJson(res, 200, { entries: a.log ? a.log.read(Number.isFinite(n) ? Math.min(1000, Math.max(1, Math.floor(n))) : 200) : [] })
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  /** The scope a route needs (§6.6); null for a route that is not one of them. */
  function routeScope(pathname: string): Scope | null {
    if (pathname === '/api/home' || pathname === '/api/events' || /^\/api\/rpc\//.test(pathname) || /^\/api\/push\//.test(pathname)) return 'remote'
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
    // D33: open on every listener; says only that Nisso runs here and which machine it is.
    if (pathname === '/api/ping' && auth) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' })
      return sendJson(res, 200, { nisso: true, id: auth.id })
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
        if (await o.sync(req, res, pathname, principal)) return
      } else if (await o.sync(req, res, pathname)) return
    }
    // A guest: the home answers (it checks the device token or session as today). /api/auth/* travels too (§8.6).
    if (via === 'tailnet' && o.proxy?.active()) return o.proxy.http(req, res)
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
    const m = /^\/api\/rpc\/([A-Za-z0-9_]+)$/.exec(pathname)
    if (m) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      return handleRpc(req, res, m[1], device)
    }
    const pm = /^\/api\/push\/(key|subscription|test)$/.exec(pathname)
    if (pm && o.push) return handlePush(req, res, pm[1], o.push, device)
    sendJson(res, 404, { error: 'Not found' })
  }

  const handler = (via: Via) => (req: http.IncomingMessage, res: http.ServerResponse) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (via === 'public' && !clientIp(req)) {
      res.setHeader('Connection', 'close')
      return sendJson(res, 400, { error: encodeError('mobile.badRequest') })
    }
    if (via === 'tailnet' && foreignRequest(req, false)) {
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
        sendJson(res, 500, { error: errorMessage(e) })
      })
      return
    }
    // D29: the static shell is public (the open app code, no data; strict CSP).
    serveStatic(req, res)
  }
  const server = http.createServer(handler('tailnet'))
  const publicServer = auth && o.publicPort != null ? http.createServer(handler('public')) : null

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

  const deviceStillConnected = (deviceId: string) => [...clients].some((c) => c.deviceId === deviceId)

  /**
   * The phone's last socket closed: release its chat claims and terminal attachments. A hidden phone keeps its
   * attachments (it releases only its chats): it renders nothing while hidden and its open terminal must keep
   * streaming when it shows again without a reconnect.
   */
  const clientGone = (deviceId: string) => {
    safe('clientGone', () => o.chat.clientGone(`device:${deviceId}`))
  }

  /** Drops a socket from the live set; idempotent. Releases the phone's chat claims if it was its last socket. */
  const drop = (c: Client) => {
    sockets.delete(c)
    if (!clients.delete(c) || !c.deviceId) return
    // Another live socket of the same phone keeps its sessions.
    const id = c.deviceId
    if (!deviceStillConnected(id)) clientGone(id)
  }

  /** The hello's token: a session on every listener; a legacy token on the tailnet only (D30). Needs the remote scope. */
  function helloPrincipal(token: string, via: Via): Principal | null {
    const p = (auth ? tokenPrincipal(auth, token, via) : null) ?? (legacy ? legacyPrincipal(o.devices, token, via) : null)
    return p && p.scopes.has('remote') ? p : null
  }

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage, via: Via = 'tailnet') => {
    const c: Client = { ws, deviceId: null, kind: null, via, ip: via === 'public' ? clientIp(req) : null, token: null, visible: false, alive: true }
    sockets.add(c)
    const timer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'hello timeout'), helloTimeoutMs)

    ws.on('pong', () => {
      c.alive = true
    })

    ws.on('message', (data) => {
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
          c.deviceId = p.deviceId
          c.token = p.expiresAt === undefined ? null : String(msg.token)
          c.kind = o.devices.get(p.deviceId)?.kind ?? null
          c.visible = msg.visible === true
          clients.add(c)
          // The phone reports its link 'up' only on this: by then this socket counts for its device, so a
          // late close of its previous socket no longer releases the chats it reopens.
          sendRaw(c, { type: 'ready' })
          const snap = o.snapshot()
          send(c, 'conn', [snap.conn])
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
          if (!c.visible) safe('clientGone', () => o.chat.clientGone(`device:${c.deviceId}`))
        }
      })
    })

    ws.on('close', () => {
      clearTimeout(timer)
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
    if (pathname !== '/api/events') return reject('404 Not Found')
    if (via === 'public') {
      if (!auth) return reject('404 Not Found')
      const ip = clientIp(req)
      if (!ip) return reject('400 Bad Request')
      // Not refused for a blocked source: the hello is judged by its token. Waiting hellos are what is limited.
      const source = ipKey(ip)
      const pending = [...sockets].filter((c) => !c.deviceId && c.ip)
      if (pending.filter((c) => ipKey(c.ip!) === source).length >= MAX_PENDING_WS) return reject('429 Too Many Requests')
      if (pending.length >= MAX_PENDING_WS_ALL) pending[0].ws.terminate()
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
  publicServer?.on('upgrade', onUpgrade('public'))

  const removeSink = o.broadcaster.addSink((channel, args) => {
    const key = PUSH_KEY_BY_CHANNEL.get(channel)
    if (!key) return
    for (const c of clients) send(c, key, args)
  })

  /** Stops pushes at once; gives the phone a moment to read 4401, then kills the socket even if the close never completes. */
  function endClient(c: Client, reason: string): void {
    drop(c)
    safe('revoke', () => c.ws.close(CLOSE_UNAUTHORIZED, reason))
    setTimeout(() => c.ws.terminate(), revokeGraceMs).unref?.()
  }
  const onRevoked = (id: string) => {
    for (const c of [...sockets]) if (c.deviceId === id) endClient(c, 'revoked')
  }
  o.devices.on('revoked', onRevoked)

  const dispose = () => {
    clearInterval(heartbeat)
    removeSink()
    o.devices.off('revoked', onRevoked)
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

  return (async (): Promise<Bridge> => {
    let port: number
    let publicPort: number | null = null
    try {
      port = await listen(server, o.port)
      if (publicServer) publicPort = await listen(publicServer, o.publicPort!)
    } catch (e) {
      dispose()
      if (server.listening) await closeServer(server)
      throw e
    }
    {
      return {
        port,
        publicPort,
        anyVisible: () => [...clients].some((c) => c.visible),
        visibleDeviceIds: () => new Set([...clients].filter((c) => c.visible && c.deviceId).map((c) => c.deviceId!)),
        close: async () => {
          dispose()
          for (const ws of wss.clients) ws.terminate()
          wss.close()
          await Promise.all([closeServer(server), ...(publicServer ? [closeServer(publicServer)] : [])])
        }
      }
    }
  })()
}
