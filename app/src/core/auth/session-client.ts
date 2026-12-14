import { signedText, signWithMacKey } from './keys'

/**
 * The Mac's side of device sessions (spec https pairing §8.3, D32): one `SessionSource` per VPS origin serves every
 * Mac-side caller (the hub client, the reachability probe, the pairing-code UI, the device list and the audit view).
 * A Cloud login (§10) fills the same interface later; callers never know where the token came from.
 */
export interface SessionSource {
  /** A valid bearer for this origin; refreshes at 80 % of the TTL. */
  token(): Promise<string>
  /** Called once after a 401: drop the cached token and get a new one. */
  invalidate(): void
}

/** `/api/auth/session` refused this device: it was revoked (or never paired here). */
export class AuthRefused extends Error {
  constructor() {
    super('auth refused')
  }
}

/** The origin could not be reached (network, timeout, a 5xx); the caller treats it as "unreachable". */
export class AuthUnreachable extends Error {
  constructor(readonly reason: string) {
    super(`auth unreachable: ${reason}`)
  }
}

const TIMEOUT_MS = 10_000
const SESSION_TTL_MS = 15 * 60_000

export function deviceSession(o: {
  /** The origin this Mac believes it talks to (bound into the signature). */
  origin: string
  deviceId: string
  /** base64 PKCS#8 DER (the sealed device key, opened in memory only). */
  privateKey: string
  fetch?: typeof fetch
  now?: () => number
}): SessionSource {
  const f = o.fetch ?? fetch
  const now = o.now ?? Date.now
  let cached: { token: string; refreshAt: number } | null = null
  let inflight: Promise<string> | null = null

  async function post(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    let res: Response
    try {
      res = await f(`${o.origin}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
    } catch (e) {
      throw new AuthUnreachable(e instanceof Error ? e.name : 'network')
    }
    let data: Record<string, unknown> = {}
    try {
      data = (await res.json()) as Record<string, unknown>
    } catch {
      /* judged by the status */
    }
    return { status: res.status, data }
  }

  async function fresh(): Promise<string> {
    const ch = await post('/api/auth/challenge', { deviceId: o.deviceId })
    if (ch.status !== 200 || typeof ch.data.nonce !== 'string') throw new AuthUnreachable(`http ${ch.status}`)
    const nonce = ch.data.nonce
    const sig = signWithMacKey(o.privateKey, signedText(o.origin, o.deviceId, nonce))
    const s = await post('/api/auth/session', { deviceId: o.deviceId, nonce, sig, origin: o.origin })
    if (s.status === 401) throw new AuthRefused()
    if (s.status !== 200 || typeof s.data.token !== 'string' || typeof s.data.expiresAt !== 'number') throw new AuthUnreachable(`http ${s.status}`)
    // D46: the server's absolute expiry is on its clock; this side counts the known TTL from receipt instead.
    cached = { token: s.data.token, refreshAt: now() + SESSION_TTL_MS * 0.8 }
    return s.data.token
  }

  return {
    async token() {
      if (cached && now() < cached.refreshAt) return cached.token
      inflight ??= fresh().finally(() => {
        inflight = null
      })
      return inflight
    },
    invalidate() {
      cached = null
    }
  }
}

/**
 * One authenticated call with the session: the bearer is added; a 401 drops the token and the call is made once more
 * with a fresh one. A second 401 is returned to the caller as is.
 */
export async function withSession(auth: SessionSource, call: (bearer: string) => Promise<Response>): Promise<Response> {
  const first = await call(await auth.token())
  if (first.status !== 401) return first
  auth.invalidate()
  return call(await auth.token())
}
