// The device's side of device keys (spec https pairing §6.2–§6.4): a key paired with a code, and the 15-minute sessions it
// proves itself for. Where the key is and who signs with it is the caller's: the phone page's is a WebCrypto key
// (renderer/mobile/web-signer.ts), the iPhone app's is in the Secure Enclave. A copy of this file is part of that app.
import { encodeError } from '../i18n/errors'

export type DeviceAlg = 'ed25519' | 'p256'

export interface StoredDevice {
  deviceId: string
  alg: DeviceAlg
  kind: 'phone' | 'view'
}

export interface DeviceSigner {
  alg: DeviceAlg
  /** Asked when pairing only. Raw, base64url: 32 bytes of Ed25519, 65 (uncompressed) of P-256. */
  publicKey(): Promise<string>
  /** Over the UTF-8 of `text`, base64url, 64 bytes; P-256 with SHA-256 as r‖s, not DER. */
  sign(text: string): Promise<string>
}

/** `D`: what is kept of the device, `S`: the signer. A store that keeps the key itself takes it from the signer. */
export interface KeyStore<D extends StoredDevice = StoredDevice, S extends DeviceSigner = DeviceSigner> {
  get(): Promise<D | null>
  put(d: StoredDevice, signer: S): Promise<void>
  clear(): Promise<void>
}

export interface DeviceAuthOpts<D extends StoredDevice = StoredDevice, S extends DeviceSigner = DeviceSigner> {
  base: string
  store: KeyStore<D, S>
  /** The signer of a stored device; null = the one to pair with. */
  signerFor(d: D | null): Promise<S>
  fetch?: typeof fetch
  now?: () => number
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

const SESSION_TTL_MS = 15 * 60_000
const TIMEOUT_MS = 20_000
const OFFLINE = encodeError('mobile.macOffline')

/** `/pair#code=XXXX-XXXX[&kind=view&name=…]`; null on any other page. */
export function readPairLink(l: { pathname: string; hash: string }): { code: string; kind: 'phone' | 'view'; name: string } | null {
  if (l.pathname !== '/pair' && l.pathname !== '/desktop.html') return null
  const q = new URLSearchParams(l.hash.replace(/^#/, ''))
  const code = (q.get('code') ?? '').toUpperCase()
  if (!/^[0-9A-Z]{4}-?[0-9A-Z]{4}$/.test(code)) return null
  return { code, kind: q.get('kind') === 'view' ? 'view' : 'phone', name: (q.get('name') ?? '').slice(0, 60) }
}

export function createDeviceAuth<D extends StoredDevice, S extends DeviceSigner>(o: DeviceAuthOpts<D, S>): DeviceAuth {
  const origin = new URL(o.base).origin
  const f: typeof fetch = o.fetch ?? ((...a) => globalThis.fetch(...a))
  const now = o.now ?? Date.now
  let device: { id: string; signer(): Promise<S> } | null = null
  let session: { token: string; refreshAt: number } | null = null
  let inflight: Promise<string> | null = null

  async function post(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    // Not AbortSignal.timeout: React Native has none.
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      const res = await f(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal })
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      return { status: res.status, data: data ?? {} }
    } catch {
      throw new Error(OFFLINE)
    } finally {
      clearTimeout(timer)
    }
  }

  async function fresh(d: NonNullable<typeof device>): Promise<string> {
    const ch = await post('/api/auth/challenge', { deviceId: d.id })
    if (ch.status !== 200 || typeof ch.data.nonce !== 'string') throw new Error(typeof ch.data.error === 'string' ? ch.data.error : OFFLINE)
    const nonce = ch.data.nonce
    const sig = await (await d.signer()).sign(`nisso-auth-v1\n${origin}\n${d.id}\n${nonce}`)
    const s = await post('/api/auth/session', { deviceId: d.id, nonce, sig, origin })
    if (s.status === 401) throw new AuthRefusedError()
    if (s.status !== 200 || typeof s.data.token !== 'string') throw new Error(typeof s.data.error === 'string' ? s.data.error : OFFLINE)
    // Forgotten (unpaired) meanwhile: never revive it.
    if (device !== d) throw new AuthRefusedError()
    session = { token: s.data.token, refreshAt: now() + SESSION_TTL_MS * 0.8 }
    return s.data.token
  }

  return {
    async load() {
      const d = await o.store.get().catch(() => null)
      device = d && { id: d.deviceId, signer: () => o.signerFor(d) }
    },
    paired: () => !!device,
    deviceId: () => device?.id ?? null,
    async pair(code, name, kind) {
      const signer = await o.signerFor(null)
      const r = await post('/api/auth/pair', { code, name, kind, alg: signer.alg, publicKey: await signer.publicKey() })
      if (r.status !== 200 || typeof r.data.deviceId !== 'string') throw new Error(typeof r.data.error === 'string' ? r.data.error : OFFLINE)
      const id = r.data.deviceId
      await o.store.put({ deviceId: id, alg: signer.alg, kind }, signer)
      device = { id, signer: async () => signer }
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
