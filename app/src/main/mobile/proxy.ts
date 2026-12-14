import type http from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer } from 'ws'
import { encodeError } from '../../shared/i18n/errors'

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
const FORWARD = ['authorization', 'content-type', 'accept']

function unreachable(res: http.ServerResponse): void {
  if (res.headersSent) return void res.destroy()
  const data = JSON.stringify({ error: UNREACHABLE })
  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' })
  res.end(data)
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
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readRaw(req)
      let r: Response
      try {
        r = await o.fetch(`${origin}${req.url ?? '/'}`, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
      } catch {
        return unreachable(res)
      }
      const data = Buffer.from(await r.arrayBuffer())
      res.writeHead(r.status, {
        'Content-Type': r.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(data)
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
