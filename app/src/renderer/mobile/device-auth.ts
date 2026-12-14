// The browser side of device keys (spec https pairing §6.2–§6.4): a non-extractable WebCrypto key in IndexedDB, paired
// with a code, and 15-minute sessions it proves itself for. Used on a VPS's public address; the tailnet keeps tokens.
import { encodeError } from '../../shared/i18n/errors'

export type DeviceAlg = 'ed25519' | 'p256'

export interface StoredDevice {
  deviceId: string
  alg: DeviceAlg
  kind: 'phone' | 'view'
  /** `extractable: false`: page code can sign with it, never read it. */
  privateKey: CryptoKey
}

export interface KeyStore {
  get(): Promise<StoredDevice | null>
  put(d: StoredDevice): Promise<void>
  clear(): Promise<void>
}

export interface DeviceAuth {
  /** Reads the stored key; call once before `paired()`. */
  load(): Promise<void>
  paired(): boolean
  deviceId(): string | null
  pair(code: string, name: string, kind: 'phone' | 'view'): Promise<void>
  /** A valid session token; refreshes at 80 % of its life. AuthRefusedError = this device was revoked. */
  token(): Promise<string>
  invalidate(): void
  forget(): Promise<void>
}

export class AuthRefusedError extends Error {
  constructor() {
    super('auth refused')
  }
}

/** The page asks the Mac to pair its view again (the view's navigation guard catches it, §8.5). */
export const NEEDS_PAIRING_URL = 'nisso:needs-pairing'

const SESSION_TTL_MS = 15 * 60_000
const TIMEOUT_MS = 20_000
const OFFLINE = encodeError('mobile.macOffline')

/** Keys on any https origin that is not the tailnet (and not the development bridge on loopback). */
export function usesDeviceKeys(base: string): boolean {
  try {
    const u = new URL(base)
    return u.protocol === 'https:' && !u.hostname.endsWith('.ts.net') && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1'
  } catch {
    return false
  }
}

/** `/pair#code=XXXX-XXXX[&kind=view&name=…]`; null on any other page. */
export function readPairLink(l: { pathname: string; hash: string }): { code: string; kind: 'phone' | 'view'; name: string } | null {
  if (l.pathname !== '/pair') return null
  const q = new URLSearchParams(l.hash.replace(/^#/, ''))
  const code = (q.get('code') ?? '').toUpperCase()
  if (!/^[0-9A-Z]{4}-?[0-9A-Z]{4}$/.test(code)) return null
  return { code, kind: q.get('kind') === 'view' ? 'view' : 'phone', name: (q.get('name') ?? '').slice(0, 60) }
}

type KeyPair = { privateKey: CryptoKey; publicKey: CryptoKey }

const b64url = (b: ArrayBuffer | Uint8Array): string => {
  let s = ''
  for (const x of b instanceof Uint8Array ? b : new Uint8Array(b)) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Ed25519, or P-256 where this browser's WebCrypto has no Ed25519 (older iOS). */
export async function makeDeviceKey(subtle: SubtleCrypto): Promise<{ alg: DeviceAlg; privateKey: CryptoKey; publicKey: string }> {
  let alg: DeviceAlg = 'ed25519'
  let pair: KeyPair
  try {
    pair = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as unknown as KeyPair
  } catch {
    alg = 'p256'
    pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as unknown as KeyPair
  }
  return { alg, privateKey: pair.privateKey, publicKey: b64url(await subtle.exportKey('raw', pair.publicKey)) }
}

export function createDeviceAuth(o: { base: string; store: KeyStore; fetch?: typeof fetch; subtle?: SubtleCrypto; now?: () => number }): DeviceAuth {
  const origin = new URL(o.base).origin
  const f: typeof fetch = o.fetch ?? ((...a) => globalThis.fetch(...a))
  const subtle = (): SubtleCrypto => o.subtle ?? globalThis.crypto.subtle
  const now = o.now ?? Date.now
  let device: StoredDevice | null = null
  let session: { token: string; refreshAt: number } | null = null
  let inflight: Promise<string> | null = null

  async function post(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    let res: Response
    try {
      res = await f(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      throw new Error(OFFLINE)
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return { status: res.status, data: data ?? {} }
  }

  async function fresh(d: StoredDevice): Promise<string> {
    const ch = await post('/api/auth/challenge', { deviceId: d.deviceId })
    if (ch.status !== 200 || typeof ch.data.nonce !== 'string') throw new Error(typeof ch.data.error === 'string' ? ch.data.error : OFFLINE)
    const nonce = ch.data.nonce
    const text = new TextEncoder().encode(`nisso-auth-v1\n${origin}\n${d.deviceId}\n${nonce}`)
    const sig = b64url(await subtle().sign(d.alg === 'ed25519' ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' }, d.privateKey, text))
    const s = await post('/api/auth/session', { deviceId: d.deviceId, nonce, sig, origin })
    if (s.status === 401) throw new AuthRefusedError()
    if (s.status !== 200 || typeof s.data.token !== 'string') throw new Error(typeof s.data.error === 'string' ? s.data.error : OFFLINE)
    // Forgotten (unpaired) meanwhile: never revive it.
    if (device !== d) throw new AuthRefusedError()
    session = { token: s.data.token, refreshAt: now() + SESSION_TTL_MS * 0.8 }
    return s.data.token
  }

  return {
    async load() {
      device = await o.store.get().catch(() => null)
    },
    paired: () => !!device,
    deviceId: () => device?.deviceId ?? null,
    async pair(code, name, kind) {
      const key = await makeDeviceKey(subtle())
      const r = await post('/api/auth/pair', { code, name, kind, alg: key.alg, publicKey: key.publicKey })
      if (r.status !== 200 || typeof r.data.deviceId !== 'string') throw new Error(typeof r.data.error === 'string' ? r.data.error : OFFLINE)
      const d: StoredDevice = { deviceId: r.data.deviceId, alg: key.alg, kind, privateKey: key.privateKey }
      await o.store.put(d)
      device = d
      session = null
    },
    async token() {
      if (session && now() < session.refreshAt) return session.token
      if (!device) throw new AuthRefusedError()
      const d = device
      inflight ??= fresh(d).finally(() => {
        inflight = null
      })
      return inflight
    },
    invalidate() {
      session = null
    },
    async forget() {
      device = null
      session = null
      await o.store.clear().catch(() => undefined)
    }
  }
}
