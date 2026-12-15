import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { signedText, verifySignature } from './keys'
import type { KeyAlg, Scope } from './types'

/**
 * Challenge and session store (spec https pairing §6.4, D9, D10). Everything lives in memory: a brain restart drops
 * every nonce and session and clients sign in again. A nonce is valid 60 s for one device id and opens one session. It
 * is not stored when it is made (it carries its expiry and a MAC under a key of this process), so a flood of
 * challenges cannot push out a real device's; only the used ones are remembered, until they expire. Session tokens are
 * kept as SHA-256 only, live 15 minutes (not sliding), at most 8 per device. No client clock is involved (D46).
 */
export const NONCE_TTL_MS = 60_000
export const SESSION_TTL_MS = 15 * 60_000
export const MAX_SESSIONS_PER_DEVICE = 8

export interface DeviceKeyInfo {
  alg: KeyAlg
  publicKey: string
  scopes: readonly Scope[]
}

export interface SessionGrant {
  token: string
  expiresAt: number
  scopes: Scope[]
  deviceId: string
}

export interface LiveSession {
  deviceId: string
  scopes: readonly Scope[]
  expiresAt: number
}

export interface SessionStoreOptions {
  /** The device's key and scopes; null for an unknown or revoked device (or one without a key). */
  lookup: (deviceId: string) => DeviceKeyInfo | null
  /** The origins this server answers for (SERVER_ENV.PUBLIC_ORIGINS plus the tailnet origin). */
  origins: () => readonly string[]
  now?: () => number
  nonceTtlMs?: number
  sessionTtlMs?: number
  maxPerDevice?: number
}

/** What a device sends to prove itself; nothing in it is believed. */
export interface Proof {
  deviceId: unknown
  nonce: unknown
  sig: unknown
  origin: unknown
  alsoOrigin?: string | null
}

/** Why a session was refused (for the audit log only; the client always gets the same `auth.refused`). */
export type RefusedReason = 'nonce' | 'origin' | 'device' | 'signature'

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')
const DEVICE_ID = /^[0-9a-f]{16}$/

export class SessionStore {
  private secret = randomBytes(32)
  /** Nonces that opened a session, until they expire (single use). Only a paired device adds to it. */
  private readonly used = new Map<string, number>()
  /** Revoked devices: their nonces made until then are dead. */
  private readonly droppedAt = new Map<string, number>()
  private readonly sessions = new Map<string, LiveSession>()
  private readonly now: () => number
  private readonly nonceTtl: number
  private readonly sessionTtl: number
  private readonly maxPerDevice: number
  /** The last refusal's reason (audit only). */
  lastRefusal: RefusedReason | null = null

  constructor(private readonly o: SessionStoreOptions) {
    this.now = o.now ?? Date.now
    this.nonceTtl = o.nonceTtlMs ?? NONCE_TTL_MS
    this.sessionTtl = o.sessionTtlMs ?? SESSION_TTL_MS
    this.maxPerDevice = o.maxPerDevice ?? MAX_SESSIONS_PER_DEVICE
  }

  /** Always answers, even for an unknown id (D10): a device id cannot be probed. */
  challenge(deviceId: string): { nonce: string; expiresAt: number } {
    const t = this.now()
    this.sweep(t)
    const expiresAt = t + this.nonceTtl
    const head = Buffer.alloc(22)
    randomBytes(16).copy(head)
    head.writeUIntBE(expiresAt, 16, 6)
    return { nonce: Buffer.concat([head, this.mac(head, String(deviceId ?? ''))]).toString('base64url'), expiresAt }
  }

  private mac(head: Buffer, deviceId: string): Buffer {
    return createHmac('sha256', this.secret).update(head).update(deviceId, 'utf8').digest()
  }

  /** The expiry of a nonce this process made for this device, or null. */
  private nonceExpiry(nonce: string, deviceId: string): number | null {
    if (nonce.length !== 72) return null
    const b = Buffer.from(nonce, 'base64url')
    if (b.length !== 54 || b.toString('base64url') !== nonce) return null
    const head = b.subarray(0, 22)
    return timingSafeEqual(b.subarray(22), this.mac(head, deviceId)) ? head.readUIntBE(16, 6) : null
  }

  /**
   * A session for a valid signature over a live nonce of this device and one of our origins; else null.
   * `alsoOrigin`: one more origin this request may sign for (the tailnet listener's own `https://<host>`).
   */
  session(i: Proof): SessionGrant | null {
    const deviceId = typeof i.deviceId === 'string' ? i.deviceId : ''
    let dev: DeviceKeyInfo | null = null
    if (!this.prove(i, () => (dev = this.o.lookup(deviceId)))) return null
    return this.grant(deviceId, dev!.scopes)
  }

  /** Opens a session without asking anything: for a device that has just proven itself. */
  grant(deviceId: string, scopes: readonly Scope[]): SessionGrant {
    const token = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + this.sessionTtl
    this.sessions.set(sha(token), { deviceId, scopes: [...scopes], expiresAt })
    this.capDevice(deviceId)
    return { token, expiresAt, scopes: [...scopes], deviceId }
  }

  /** Whether this is signed, with the key `keyOf` gives, over a live nonce of this device and one of our origins. It uses the nonce up. */
  prove(i: Proof, keyOf: () => Pick<DeviceKeyInfo, 'alg' | 'publicKey'> | null): boolean {
    const t = this.now()
    const refuse = (r: RefusedReason): false => {
      this.lastRefusal = r
      return false
    }
    const nonce = typeof i.nonce === 'string' ? i.nonce : ''
    const deviceId = typeof i.deviceId === 'string' ? i.deviceId : ''
    const expiry = this.nonceExpiry(nonce, deviceId)
    if (expiry === null || expiry < t || this.used.has(nonce)) return refuse('nonce')
    if (expiry - this.nonceTtl <= (this.droppedAt.get(deviceId) ?? -Infinity)) return refuse('nonce')
    const origin = typeof i.origin === 'string' ? i.origin : ''
    if (!origin || !(this.o.origins().includes(origin) || (!!i.alsoOrigin && i.alsoOrigin === origin))) return refuse('origin')
    if (!DEVICE_ID.test(deviceId)) return refuse('device')
    const dev = keyOf()
    if (!dev) return refuse('device')
    if (typeof i.sig !== 'string' || !verifySignature(dev.alg, dev.publicKey, signedText(origin, deviceId, nonce), i.sig)) return refuse('signature')
    this.lastRefusal = null
    this.used.set(nonce, expiry)
    return true
  }

  /** The live session for a bearer token, or null (expired, dropped, or unknown). The device must still exist. */
  verify(token: string): LiveSession | null {
    if (!token || token.length > 200) return null
    const key = sha(token)
    const s = this.sessions.get(key)
    if (!s) return null
    if (s.expiresAt <= this.now()) {
      this.sessions.delete(key)
      return null
    }
    // Revocation takes effect on the next request: the device list is the authority.
    if (!this.o.lookup(s.deviceId)) {
      this.dropDevice(s.deviceId)
      return null
    }
    return s
  }

  /** Revoke: every session and open nonce of the device goes. */
  dropDevice(deviceId: string): void {
    for (const [k, s] of this.sessions) if (s.deviceId === deviceId) this.sessions.delete(k)
    this.droppedAt.set(deviceId, this.now())
  }

  /** Ends the sessions of every device that is not known any more. */
  review(): void {
    for (const id of new Set([...this.sessions.values()].map((s) => s.deviceId))) if (!this.o.lookup(id)) this.dropDevice(id)
  }

  dropAll(): void {
    this.sessions.clear()
    this.secret = randomBytes(32)
  }

  /** Live session count (tests, the status line). */
  size(): number {
    return this.sessions.size
  }

  private capDevice(deviceId: string): void {
    const mine = [...this.sessions].filter(([, s]) => s.deviceId === deviceId)
    // Insertion order: the oldest first.
    for (let i = 0; i < mine.length - this.maxPerDevice; i++) this.sessions.delete(mine[i][0])
  }

  private sweep(t: number): void {
    for (const [k, at] of this.used) if (at < t) this.used.delete(k)
    for (const [k, at] of this.droppedAt) if (at + this.nonceTtl < t) this.droppedAt.delete(k)
    for (const [k, s] of this.sessions) if (s.expiresAt <= t) this.sessions.delete(k)
  }
}
