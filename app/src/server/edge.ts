import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import tls from 'node:tls'
import type { AuthLog } from '../core/auth/audit'
import { edgeConfigFile } from '../core/vps/edge'
import { makeSelfSigned, spkiPin } from '../core/vps/selfsigned'
import { VPS_PATHS } from '../core/vps/units'

/**
 * The brain's side of the edge (spec https pairing §7.5, §7.6): `brain-cli edge status|selfsign`, and the
 * 6-hourly certificate check. The status is read by a TLS connect to the edge itself, so it reports what clients see.
 */
export interface EdgeStatus {
  /** The public origin from SERVER_ENV.PUBLIC_ORIGINS (the first), or null on a tailnet-only install. */
  origin: string | null
  host: string | null
  port: number | null
  mode: 'acme' | 'selfsigned' | null
  up: boolean
  notAfter: number | null
  issuer: string | null
  /** base64 SHA-256 of the served certificate's SPKI (the Mac's pin in self-signed mode). */
  pin: string | null
}

export function firstOrigin(env: NodeJS.ProcessEnv): URL | null {
  const raw = String(env[SERVER_ENV.PUBLIC_ORIGINS] ?? '').split(',')[0]?.trim()
  try {
    return raw ? new URL(raw) : null
  } catch {
    return null
  }
}

/** The served certificate, by a TLS connect to `connectHost:port` (the edge binds the public IP, or all addresses). */
export function peerCertificate(o: { host: string; port: number; servername?: string; timeoutMs?: number }): Promise<tls.PeerCertificate | null> {
  return new Promise((resolve) => {
    let done = false
    const finish = (v: tls.PeerCertificate | null) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(v)
    }
    const socket = tls.connect({ host: o.host, port: o.port, rejectUnauthorized: false, ...(o.servername && isIP(o.servername) === 0 ? { servername: o.servername } : {}) }, () => {
      const c = socket.getPeerCertificate(false)
      finish(c && Object.keys(c).length ? c : null)
    })
    socket.setTimeout(o.timeoutMs ?? 5000, () => finish(null))
    socket.on('error', () => finish(null))
  })
}

export async function edgeStatus(o: { env: NodeJS.ProcessEnv; appId?: string; connect?: typeof peerCertificate }): Promise<EdgeStatus> {
  const u = firstOrigin(o.env)
  let mode: EdgeStatus['mode'] = null
  try {
    const text = fs.readFileSync(edgeConfigFile(o.appId ?? (o.env[SERVER_ENV.APP_ID] || VPS_USER)), 'utf8')
    mode = /^\s*tls \S+\.pem \S+\.pem\s*$/m.test(text) ? 'selfsigned' : /issuer acme/.test(text) ? 'acme' : null
  } catch {
    mode = null
  }
  if (!u) return { origin: null, host: null, port: null, mode, up: false, notAfter: null, issuer: null, pin: null }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = Number(u.port || 443)
  const cert = await (o.connect ?? peerCertificate)({ host, port, servername: host })
  return {
    origin: u.origin,
    host,
    port,
    mode,
    up: !!cert,
    notAfter: cert?.valid_to ? Date.parse(cert.valid_to) : null,
    issuer: cert?.issuer ? [cert.issuer.O, cert.issuer.CN].filter(Boolean).join(' / ') || null : null,
    pin: cert?.raw ? spkiPin(cert.raw) : null
  }
}

/** D17: the self-signed certificate for the IP, kept when one for the same host has 30+ days left. */
export function edgeSelfsign(o: { host: string; edgeData?: string; now?: number }): { pin: string; notAfter: number } {
  const dir = join(o.edgeData ?? VPS_PATHS.edgeData, 'selfsigned')
  const certFile = join(dir, 'cert.pem')
  const now = o.now ?? Date.now()
  try {
    const old = fs.readFileSync(certFile, 'utf8')
    const x = new X509Certificate(old)
    const sameHost = isIP(o.host) ? x.checkIP(o.host) !== undefined : x.checkHost(o.host) !== undefined
    if (sameHost && Date.parse(x.validTo) - now > 30 * 24 * 3600_000) return { pin: spkiPin(old), notAfter: Date.parse(x.validTo) }
  } catch {
    /* none yet */
  }
  const s = makeSelfSigned(o.host, now)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(dir, 'key.pem'), s.keyPem, { mode: 0o600 })
  fs.writeFileSync(certFile, s.certPem, { mode: 0o644 })
  return { pin: s.pin, notAfter: s.notAfter }
}

export const CERT_CHECK_MS = 6 * 3600_000
export const CERT_WARN_MS = 48 * 3600_000

/**
 * §7.6, D18: every 6 hours the brain reads its own certificate. Under 48 h left (ACME mode): a `cert.failing` audit
 * line and `onFailing` (the VPS's inbox item, which phones get pushed). A later certificate: `cert.renewed`. No
 * answer: `edge.down`, once per outage.
 */
export function startCertWatch(o: {
  env: NodeJS.ProcessEnv
  log: AuthLog | null
  onFailing: (failing: boolean) => void
  status?: () => Promise<EdgeStatus>
  now?: () => number
  everyMs?: number
}): { stop(): void; check(): Promise<void> } {
  const now = o.now ?? Date.now
  let lastNotAfter: number | null = null
  let down = false
  const check = async (): Promise<void> => {
    const s = await (o.status ?? (() => edgeStatus({ env: o.env })))().catch(() => null)
    if (!s || !s.origin) return
    if (!s.up) {
      if (!down) o.log?.append({ event: 'edge.down' })
      down = true
      return
    }
    down = false
    if (s.notAfter && lastNotAfter && s.notAfter > lastNotAfter) o.log?.append({ event: 'cert.renewed' })
    if (s.notAfter) lastNotAfter = s.notAfter
    const failing = s.mode !== 'selfsigned' && !!s.notAfter && s.notAfter - now() < CERT_WARN_MS
    if (failing) o.log?.append({ event: 'cert.failing', reason: s.notAfter! <= now() ? 'expired' : 'under 48h' })
    o.onFailing(failing)
  }
  const first = setTimeout(() => void check(), 60_000)
  first.unref?.()
  const timer = setInterval(() => void check(), o.everyMs ?? CERT_CHECK_MS)
  timer.unref?.()
  return {
    stop() {
      clearTimeout(first)
      clearInterval(timer)
    },
    check
  }
}

/** `brain-cli edge status | selfsign <host>`. */
export async function edgeCommand(o: { env: NodeJS.ProcessEnv }, sub: string, args: string[]): Promise<unknown | null> {
  if (sub === 'status' && !args.length) return edgeStatus({ env: o.env })
  if (sub === 'selfsign' && args.length === 1) {
    const host = args[0]
    if (isIP(host) === 0 && !/^[a-z0-9.-]{1,253}$/i.test(host)) throw new Error('edge selfsign: bad host')
    return edgeSelfsign({ host, edgeData: o.env[SERVER_ENV.EDGE_DATA] || undefined })
  }
  return null
}
