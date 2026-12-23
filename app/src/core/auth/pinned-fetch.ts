import { createHash, X509Certificate } from 'node:crypto'
import http from 'node:http'
import tls from 'node:tls'
import { Readable } from 'node:stream'

/**
 * D17 self-signed mode (spec https pairing §8.3): a `fetch` that accepts exactly the pinned certificate (its SPKI
 * SHA-256) for one origin and nothing else. The TLS handshake and the pin check finish before a single request byte
 * is written: the socket is handed to the HTTP client only once it is verified. Other origins are refused.
 */
export class PinMismatch extends Error {
  constructor() {
    super('certificate pin mismatch')
    this.name = 'PinMismatch'
  }
}

export const spkiOf = (der: Buffer): string => createHash('sha256').update(new X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')

/** Opens a TLS socket and resolves only when the peer's certificate SPKI hash is `pin`. */
export function pinnedSocket(host: string, port: number, pin: string, timeoutMs = 10_000): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }) })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('TimeoutError'))
    }, timeoutMs)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      const cert = socket.getPeerCertificate(false)
      let ok = false
      try {
        ok = !!cert?.raw && spkiOf(cert.raw) === pin
      } catch {
        ok = false
      }
      if (!ok) {
        socket.destroy()
        return reject(new PinMismatch())
      }
      resolve(socket)
    })
    socket.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

/** A minimal `fetch` for one pinned origin (method, headers, string body, signal); the response streams. */
export function pinnedFetch(origin: string, pin: string): typeof fetch {
  const base = new URL(origin)
  return (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin !== base.origin) throw new TypeError('pinned fetch: another origin')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port || 443)
    const signal = init.signal ?? undefined
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    const socket = await pinnedSocket(host, port, pin)
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => (headers[k] = v))
    const body = typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : init.body == null ? undefined : String(init.body)
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body))
    return new Promise<Response>((resolve, reject) => {
      // Plain HTTP over the socket that is already encrypted and verified (https.request would judge it by the CAs).
      const req = http.request(
        { host, port, method: init.method ?? 'GET', path: `${url.pathname}${url.search}`, headers: { host: url.host, ...headers }, createConnection: () => socket },
        (res: http.IncomingMessage) => {
          if (init.redirect === 'error' && res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
            res.destroy()
            return reject(new TypeError('redirect'))
          }
          const h = new Headers()
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') h.set(k, v)
          const status = res.statusCode ?? 502
          const stream = status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream)
          resolve(new Response(stream, { status, headers: h }))
        }
      )
      const abort = () => {
        req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      signal?.addEventListener('abort', abort, { once: true })
      req.on('error', reject)
      req.on('close', () => signal?.removeEventListener('abort', abort))
      req.end(body)
    })
  }) as typeof fetch
}
