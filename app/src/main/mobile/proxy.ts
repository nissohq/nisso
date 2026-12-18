import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer } from 'ws'
import { transcribeLimitMs } from '../../shared/dictation'
import { encodeError } from '../../shared/i18n/errors'
import { UPLOAD_PIECE } from '../../shared/mobile'
import { SLOW_RPCS, SLOW_RPC_TIMEOUT_MS, WITH_FILES, filesLimitMs } from '../../shared/remote'

/**
 * A guest bridge forwards the phone's `/api/*` and the `/api/events` socket to the home (spec 30 §3). It is not an auth
 * path of its own: the guest's gate 1 (the Tailscale owner header) still runs first, and the home checks the device
 * token exactly as today. Only the request basics travel: never the client's Tailscale identity, cookies or Host.
 */
export interface GuestProxy {
  /** False when this machine is (again) the home: the bridge then serves everything itself. */
  active(): boolean
  http(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>
  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void
}

const UNREACHABLE = encodeError('homebase.homeUnreachable')
const MAX_BODY = 25 * 1024 * 1024
const TIMEOUT_MS = 30_000
const MAX_WS_MESSAGE = 64 * 1024
const DICTATION = '/api/rpc/dictationTranscribe'
/** A piece of a file, at 4 MB on slow mobile data. What came of it by then is kept (`chat/uploads.ts`). */
const PIECE_MS = 300_000
const FORWARD = ['authorization', 'content-type', 'accept']

function refuse(res: http.ServerResponse, status: number, error: string): void {
  if (res.headersSent) return void res.destroy()
  const data = JSON.stringify({ error })
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' })
  res.end(data)
}

const unreachable = (res: http.ServerResponse): void => refuse(res, 503, UNREACHABLE)

/** Aborts when the answer is out, or before that when the caller hangs up. */
export function whenClosed(res: http.ServerResponse): AbortSignal {
  const c = new AbortController()
  if (res.destroyed) c.abort()
  else res.once('close', () => c.abort())
  return c.signal
}

/**
 * Reads away what still comes of a body that was refused or given up, so that the next request on the same connection is
 * heard. Ends the connection when that is more than a piece.
 */
export function readAway(req: http.IncomingMessage): void {
  if (req.readableEnded || req.destroyed) return
  let left = UPLOAD_PIECE
  req.on('data', (c: Buffer) => {
    if ((left -= c.length) < 0) req.destroy()
  })
  req.resume()
}

/** The arguments of a call that may take files along. */
function argsOf(body: Buffer): unknown {
  try {
    return (JSON.parse(String(body)) as { args?: unknown } | null)?.args
  } catch {
    return null
  }
}

interface Answer {
  status: number
  type: string | null
  data: Buffer
}

/** Node's `fetch` gives up when an answer takes more than 5 minutes to begin, and that cannot be set; this waits for `signal`. */
function patientPost(url: string, headers: Record<string, string>, body: Buffer, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, { method: 'POST', headers: { ...headers, 'Content-Length': String(body.length) }, signal }, (res) => {
      readRaw(res).then((data) => resolve({ status: res.statusCode ?? 502, type: res.headers['content-type'] ?? null, data }), reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** Hands a body on as it comes; `signal` has to end it when it breaks off here. The answer may be there before all of the body is. */
function passOn(url: string, headers: Record<string, string>, from: http.IncomingMessage, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const length = from.headers['content-length']
    const req = (url.startsWith('https:') ? https : http).request(url, { method: from.method, headers: { ...headers, ...(length ? { 'Content-Length': length } : {}) }, signal }, (res) => {
      readRaw(res).then((data) => resolve({ status: res.statusCode ?? 502, type: res.headers['content-type'] ?? null, data }), reject)
    })
    req.on('error', (e) => {
      from.unpipe(req)
      reject(e)
    })
    from.pipe(req)
  })
}

function readRaw(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        req.destroy()
        reject(new Error('too large'))
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function createGuestProxy(o: {
  homeUrl: () => string | null
  /** Re-checked per request (a move can make this machine the home again); default true. */
  isGuest?: () => boolean
  fetch: typeof fetch
  wsConnect: (url: string, headers: Record<string, string>) => WebSocket
}): GuestProxy {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE })
  const base = (): string | null => {
    const u = o.homeUrl()
    if (!u) return null
    try {
      const url = new URL(u)
      // The home is reached over tailscale serve (https); plain http only on loopback (the in-test home).
      return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1') ? url.origin : null
    } catch {
      return null
    }
  }

  return {
    // Created only for a guest; with no known home url a guest answers 503 (never its own stale data).
    active: () => o.isGuest?.() ?? true,
    async http(req, res) {
      const origin = base()
      if (!origin) return unreachable(res)
      const headers: Record<string, string> = {}
      for (const h of FORWARD) {
        const v = req.headers[h]
        if (typeof v === 'string') headers[h] = v
      }
      const method = req.method ?? 'GET'
      const path = (req.url ?? '').split('?')[0]
      const name = path.replace('/api/rpc/', '')
      const slow = SLOW_RPCS.has(name)
      const answer = (a: Answer): void => {
        res.writeHead(a.status, {
          'Content-Type': a.type ?? 'application/octet-stream',
          'Content-Length': a.data.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        res.end(a.data)
      }
      if (method === 'PUT' && path.startsWith('/api/upload/')) {
        if (Number(req.headers['content-length']) > UPLOAD_PIECE) return refuse(res, 413, encodeError('mobile.tooLarge'))
        try {
          return answer(await passOn(`${origin}${req.url}`, headers, req, AbortSignal.any([AbortSignal.timeout(PIECE_MS), whenClosed(res)])))
        } catch {
          return unreachable(res)
        } finally {
          req.unpipe()
          readAway(req)
        }
      }
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readRaw(req)
      if (method === 'POST' && body && path === DICTATION) {
        // The body is the sound in base64, and a few bytes around it.
        const late = AbortSignal.timeout(transcribeLimitMs((body.length * 3) / 4))
        try {
          return answer(await patientPost(`${origin}${req.url}`, headers, body, AbortSignal.any([late, whenClosed(res)])))
        } catch {
          return late.aborted ? refuse(res, 504, encodeError('dictation.tooSlow')) : unreachable(res)
        }
      }
      const filesMs = method === 'POST' && body && WITH_FILES.has(name) ? filesLimitMs(name, argsOf(body)) : null
      if (body && filesMs) {
        try {
          return answer(await patientPost(`${origin}${req.url}`, headers, body, AbortSignal.any([AbortSignal.timeout(filesMs), whenClosed(res)])))
        } catch {
          return unreachable(res)
        }
      }
      let r: Response
      try {
        r = await o.fetch(`${origin}${req.url ?? '/'}`, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(slow ? SLOW_RPC_TIMEOUT_MS : TIMEOUT_MS) })
      } catch {
        return unreachable(res)
      }
      answer({ status: r.status, type: r.headers.get('content-type'), data: Buffer.from(await r.arrayBuffer()) })
    },
    upgrade(req, socket, head) {
      const origin = base()
      if (!origin) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return void socket.destroy()
      }
      const upstreamUrl = `${origin.replace(/^http/, 'ws')}/api/events`
      wss.handleUpgrade(req, socket, head, (client) => {
        const up = o.wsConnect(upstreamUrl, {})
        const pending: WebSocket.RawData[] = []
        client.on('message', (d) => (up.readyState === WebSocket.OPEN ? up.send(String(d)) : pending.push(d)))
        up.on('open', () => {
          for (const d of pending.splice(0)) up.send(String(d))
        })
        up.on('message', (d) => client.readyState === WebSocket.OPEN && client.send(String(d)))
        // The home's close code (4401 unpairs the phone) reaches the phone unchanged.
        up.on('close', (code, reason) => client.readyState === WebSocket.OPEN && client.close(code >= 4000 || code === 1000 ? code : 1011, reason))
        up.on('error', () => client.readyState === WebSocket.OPEN && client.close(1013, 'home unreachable'))
        client.on('close', () => up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING ? up.terminate() : undefined)
        client.on('error', () => undefined)
      })
    }
  }
}
