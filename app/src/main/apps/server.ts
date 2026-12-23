import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { tMain } from '../i18n'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'
import { LIVE_PATH } from '../../shared/apps'
import { LIVE_BODY_MAX, LIVE_TIMEOUT_MS, type LiveAnswer, type LiveAsk } from '../../core/sync/live'

const HOST = '127.0.0.1'
export const DEFAULT_APPS_PORT = APP_PORTS.apps
/** Dev builds use their own port, so a dev worktree and the installed app never fight over 9782. */
export const DEV_APPS_PORT = DEV_PORTS.apps

/** The fixed port is taken. There is no random fallback: the origin (and so each app's saved data) is tied to the port. */
export class AppsPortBusyError extends LocalizedError {
  constructor(readonly port: number) {
    super('apps.portBusy', { port })
    this.name = 'AppsPortBusyError'
  }
}

/** Strict: apps may load only their own files (plus inline code and data/blob URLs); no external connections. */
export const APP_CSP = "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf'
}

export interface AppsServerOptions {
  /** The directory of a version; null when the app (or that version) does not exist. `version` undefined = the current one. */
  resolve(slug: string, version?: number): string | null
  /** The loopback port of the service behind that version's live data; null when it has none. */
  service?(slug: string, version?: number): number | null
  /** Asks the other machine, when the service of that version runs there; null when it does not. */
  elsewhere?(slug: string, version?: number): ((ask: Omit<LiveAsk, 'slug' | 'createdAt'>) => Promise<LiveAnswer | null>) | null
  port?: number
  /** Tests: ephemeral port. */
  port0?: boolean
}

export interface AppsServer {
  port: number
  /** http://127.0.0.1:<port>/apps/<slug>/ (or .../v<n>/) */
  urlFor(slug: string, version?: number): string
  stop(): Promise<void>
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/

/** `/apps/<slug>` + optional `v<n>` + rest, from a raw (not decoded) pathname; null when malformed. */
export function parseAppPath(pathname: string): { slug: string; version?: number; rest: string[]; slash: boolean } | null {
  const parts = pathname.split('/')
  if (parts[0] !== '' || parts[1] !== 'apps' || parts.length < 3) return null
  const slug = parts[2]
  if (!SLUG.test(slug)) return null
  let i = 3
  let version: number | undefined
  const v = /^v([1-9][0-9]{0,5})$/.exec(parts[3] ?? '')
  if (v) {
    version = Number(v[1])
    i = 4
  }
  const slash = pathname.endsWith('/')
  const rest = parts.slice(i).filter((p, idx, a) => !(p === '' && idx === a.length - 1))
  return { slug, version, rest, slash }
}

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

const text = (res: http.ServerResponse, code: number, body: string, extra: Record<string, string> = {}): void => {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra }).end(body)
}

/** Resolves the requested file under `root` (a version directory), refusing anything that leaves it, symlinks included. */
async function fileUnder(root: string, rest: string[]): Promise<string | null> {
  const segs: string[] = []
  for (const raw of rest) {
    let s: string
    try {
      s = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) return null
    segs.push(s)
  }
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(root)
  } catch {
    return null
  }
  let target = path.join(realRoot, ...segs)
  try {
    let real = await fs.promises.realpath(target)
    if ((await fs.promises.stat(real)).isDirectory()) {
      target = path.join(real, 'index.html')
      real = await fs.promises.realpath(target)
    }
    const rel = path.relative(realRoot, real)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null
    return (await fs.promises.stat(real)).isFile() ? real : null
  } catch {
    return null
  }
}

/** What every answer of a service goes out with, whichever machine it runs on. */
const liveHeaders = (type: string): Record<string, string> => ({
  'content-type': type,
  'content-security-policy': APP_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store'
})

/** The same, for a service that runs on the owner's other machine. */
async function passOver(req: http.IncomingMessage, res: http.ServerResponse, ask: (a: Omit<LiveAsk, 'slug' | 'createdAt'>) => Promise<LiveAnswer | null>, target: string): Promise<void> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) > LIVE_BODY_MAX) return text(res, 413, 'Too large', { connection: 'close' })
    chunks.push(c)
  }
  const { accept, 'content-type': type } = req.headers
  const a = await ask({ method: req.method === 'POST' ? 'POST' : 'GET', path: target, ...(accept ? { accept } : {}), ...(type ? { type } : {}), ...(size ? { body: Buffer.concat(chunks).toString('base64') } : {}) })
  if (!a) return text(res, 502, tMain('errors.apps.serviceAway'))
  res.writeHead(a.status, liveHeaders(a.type)).end([204, 205, 304].includes(a.status) ? undefined : Buffer.from(a.body, 'base64'))
}

/**
 * Passes a request of the page on to its bot's service on this computer. Only what the request is made of goes there (no
 * cookie, no login, no address of the page), and only the answer's type and body come back, under the app's own policy.
 */
function passOn(req: http.IncomingMessage, res: http.ServerResponse, port: number, target: string): void {
  const down = (): void => {
    if (res.headersSent) res.destroy()
    else text(res, 502, tMain('errors.apps.serviceDown'))
  }
  const length = req.headers['content-length']
  if (Number(length) > LIVE_BODY_MAX) return text(res, 413, 'Too large')
  const headers: http.OutgoingHttpHeaders = { host: `${HOST}:${port}` }
  for (const name of ['accept', 'content-type', 'content-length'] as const) if (req.headers[name]) headers[name] = req.headers[name]
  const out = http.request({ host: HOST, port, path: target, method: req.method, headers, timeout: LIVE_TIMEOUT_MS }, (r) => {
    res.writeHead(r.statusCode ?? 502, liveHeaders(r.headers['content-type'] ?? 'application/octet-stream'))
    r.on('error', () => res.destroy()).pipe(res)
  })
  out.on('timeout', () => out.destroy(new Error('timeout'))).on('error', down)
  res.on('close', () => out.destroy())
  let size = 0
  req.on('data', (c: Buffer) => {
    if ((size += c.length) <= LIVE_BODY_MAX) return
    out.destroy()
    req.destroy()
  })
  req.pipe(out)
}

/** Static host for published apps: 127.0.0.1 only, its own port (so app code never shares an origin with the phone bridge). */
export async function startAppsServer(opts: AppsServerOptions): Promise<AppsServer> {
  let port = 0
  const hostOk = (h: string | undefined): boolean => h === `${HOST}:${port}` || h === `localhost:${port}`

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!hostOk(req.headers.host)) return text(res, 403, 'Forbidden')
    let pathname: string
    let search: string
    try {
      ;({ pathname, search } = new URL(req.url ?? '', 'http://x'))
    } catch {
      return text(res, 400, 'Bad request')
    }
    const p = parseAppPath(pathname)
    if (p?.rest[0] === LIVE_PATH) {
      if (req.method !== 'GET' && req.method !== 'POST') return text(res, 405, 'Method not allowed', { allow: 'GET, POST' })
      // Only the page itself may ask, not another web page that happens to know the address.
      const { origin, 'sec-fetch-site': site } = req.headers
      if ((origin !== undefined && origin !== `http://${req.headers.host}`) || (site !== undefined && site !== 'same-origin')) return text(res, 403, 'Forbidden')
      const service = opts.resolve(p.slug, p.version) ? (opts.service?.(p.slug, p.version) ?? null) : null
      const target = pathname.slice(pathname.indexOf(`/${LIVE_PATH}`) + LIVE_PATH.length + 1).replace(/^\/*/, '/') + search
      if (service !== null) return passOn(req, res, service, target)
      const other = opts.resolve(p.slug, p.version) ? (opts.elsewhere?.(p.slug, p.version) ?? null) : null
      return other ? passOver(req, res, other, target) : text(res, 404, 'Not found')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed', { allow: 'GET, HEAD' })
    if (!p) return text(res, 404, 'Not found')
    const root = opts.resolve(p.slug, p.version)
    if (!root) return text(res, 404, tMain('errors.apps.gone'))
    // `/apps/<slug>` -> `/apps/<slug>/` so relative urls inside the page work.
    if (!p.slash && p.rest.length === 0) {
      res.writeHead(301, { location: `${pathname}/` }).end()
      return
    }
    const file = await fileUnder(root, p.rest)
    if (!file) return text(res, 404, 'Not found')
    const st = await fs.promises.stat(file)
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(st.size),
      'content-security-policy': APP_CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': p.version === undefined ? 'no-cache' : 'max-age=300'
    })
    if (req.method === 'HEAD') return void res.end()
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('Apps server request failed:', e instanceof Error ? e.message : 'unknown error')
      if (!res.headersSent) text(res, 500, 'Internal error')
      else res.end()
    })
  })

  if (opts.port0) port = await listen(server, 0)
  else {
    const want = opts.port ?? DEFAULT_APPS_PORT
    try {
      port = await listen(server, want)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new AppsPortBusyError(want)
      throw e
    }
  }
  return {
    port,
    urlFor: (slug, version) => `http://${HOST}:${port}/apps/${slug}/${version === undefined ? '' : `v${version}/`}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
