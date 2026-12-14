import type http from 'node:http'

/**
 * Device auth (spec 2026-12-12 https pairing §6). Shared by the brain's gate chain, the CLI and the Mac's clients.
 * No Electron and no secrets here.
 */
export type Scope = 'remote' | 'sync' | 'admin'
export type DeviceKind = 'mac' | 'phone' | 'view'
export type KeyAlg = 'ed25519' | 'p256'
export type Via = 'tailnet' | 'public' | 'loopback'

/** D27: scopes follow the kind at pairing; only a Mac gets the sync and admin scopes. */
export function scopesFor(kind: DeviceKind): Scope[] {
  return kind === 'mac' ? ['sync', 'remote', 'admin'] : ['remote']
}

/** Who is calling. One type for devices now and Cloud accounts later (§10). */
export interface Principal {
  kind: 'device' | 'account'
  /** The deviceId, or the account id. */
  id: string
  deviceId: string | null
  scopes: ReadonlySet<Scope>
  via: Via
  /** A `mac` device's machine id (= the sync macId, §6.7); null otherwise. */
  machineId: string | null
  /** When the session behind it ends; absent for a legacy token (no expiry). */
  expiresAt?: number
}

export interface Authenticator {
  /** Null = this authenticator has no opinion (try the next); a Principal = in. Never throws for a bad credential. */
  authenticate(req: http.IncomingMessage, via: Via): Principal | null
}

/** The first principal of the chain, or null. */
export function authenticate(chain: readonly Authenticator[], req: http.IncomingMessage, via: Via): Principal | null {
  for (const a of chain) {
    try {
      const p = a.authenticate(req, via)
      if (p) return p
    } catch {
      /* an authenticator never lets a throw through as "in" */
    }
  }
  return null
}

/** `Authorization: Bearer <token>`, or ''. */
export function bearerOf(req: Pick<http.IncomingMessage, 'headers'>): string {
  const h = req.headers.authorization
  const m = typeof h === 'string' ? /^Bearer\s+(\S+)$/i.exec(h.trim()) : null
  return m ? m[1] : ''
}
