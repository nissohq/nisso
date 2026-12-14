import tls from 'node:tls'
import { pinnedFetch, PinMismatch } from './pinned-fetch'

/**
 * `GET <origin>/api/ping` from the Mac (spec https pairing D33): on a public IP another program could answer, so the
 * answer must be Nisso's and carry the VPS's id. The failure is named, so the UI can say which fix applies (§8.1 step 6).
 */
export type PingState = 'ok' | 'wrongId' | 'notNisso' | 'noCert' | 'unreachable'

const CERT_CODES = /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_TLS|SSL|certificate/i

function causeCode(e: unknown): string {
  const c = (e as { cause?: { code?: unknown; message?: unknown } } | null)?.cause
  return `${String(c?.code ?? '')} ${String(c?.message ?? '')} ${e instanceof Error ? e.message : ''}`
}

export async function pingVps(origin: string, o: { expectId?: string | null; pin?: string | null; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<PingState> {
  const f = o.pin ? pinnedFetch(origin, o.pin) : (o.fetch ?? fetch)
  let res: Response
  try {
    res = await f(`${origin}/api/ping`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 5000) })
  } catch (e) {
    if (e instanceof PinMismatch) return 'noCert'
    return CERT_CODES.test(causeCode(e)) ? 'noCert' : 'unreachable'
  }
  let body: { nisso?: unknown; id?: unknown } | null = null
  try {
    body = (await res.json()) as { nisso?: unknown; id?: unknown }
  } catch {
    body = null
  }
  if (!res.ok || body?.nisso !== true || typeof body.id !== 'string') return 'notNisso'
  if (o.expectId && body.id !== o.expectId) return 'wrongId'
  return 'ok'
}

/** Polls until `ok` (or a hard `wrongId`) or the deadline; the last state otherwise. */
export async function waitForPing(origin: string, o: { expectId: string; pin?: string | null; fetch?: typeof fetch; deadlineMs?: number; everyMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<PingState> {
  const end = Date.now() + (o.deadlineMs ?? 120_000)
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let last: PingState = 'unreachable'
  for (;;) {
    last = await pingVps(origin, { expectId: o.expectId, pin: o.pin, fetch: o.fetch })
    if (last === 'ok' || last === 'wrongId') return last
    if (Date.now() >= end) return last
    await sleep(o.everyMs ?? 3000)
  }
}

/** The served certificate's notAfter (ms) by a TLS connect (no verification: only the date is read), or null. */
export function certNotAfter(origin: string, timeoutMs = 5000): Promise<number | null> {
  return new Promise((resolve) => {
    let u: URL
    try {
      u = new URL(origin)
    } catch {
      return resolve(null)
    }
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const ip = /^[\d.]+$/.test(host) || host.includes(':')
    const socket = tls.connect({ host, port: Number(u.port || 443), rejectUnauthorized: false, ...(ip ? {} : { servername: host }) }, () => {
      const c = socket.getPeerCertificate(false)
      socket.destroy()
      resolve(c?.valid_to ? Date.parse(c.valid_to) : null)
    })
    socket.setTimeout(timeoutMs, () => {
      socket.destroy()
      resolve(null)
    })
    socket.on('error', () => resolve(null))
  })
}
