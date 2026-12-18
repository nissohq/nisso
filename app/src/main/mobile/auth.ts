import type http from 'node:http'
import { authLog, type AuthLog } from '../../core/auth/audit'
import { ipKey, RateLimiter } from '../../core/auth/rate-limit'
import { SessionStore } from '../../core/auth/sessions'
import { bearerOf, type Authenticator, type Principal, type Scope, type Via } from '../../core/auth/types'
import type { DeviceStore } from './devices'

/**
 * The bridge's device auth (spec https pairing §6): the session store over the device registry, the public listener's
 * rate limiter and the audit log, and the two authenticators of the gate chain.
 */
export interface BridgeAuth {
  /** What `GET /api/ping` answers to everyone (D33): the VPS's machine id, and on the Mac an id that is nothing but this (phone-access.ts). No key and no signature is bound to it. */
  id: string
  devices: DeviceStore
  sessions: SessionStore
  limiter: RateLimiter
  log: AuthLog | null
  /** The origins clients may sign for (§6.4) and the public listener's WebSocket Origin check (D44). */
  origins: () => string[]
  /** One `session` line per device per hour; one `session.fail` line per IP per minute (§6.9). */
  noteSession(deviceId: string, ip: string | null): void
  noteSessionFail(ip: string | null, reason: string): void
  /** One `ratelimit` line per source and reason in 10 minutes: a flood must not push the log's history out. */
  noteLimited(ip: string, reason: string): void
  dispose(): void
}

const HOUR = 3600_000
const MIN = 60_000

export function createBridgeAuth(o: {
  id: string
  devices: DeviceStore
  origins: () => string[]
  /** `<brainData>/auth-log.jsonl`, on the Mac `<userData>/mobile-auth-log.jsonl`; null = no audit log. */
  logFile?: string | null
  log?: AuthLog | null
  now?: () => number
}): BridgeAuth {
  const now = o.now ?? Date.now
  const sessions = new SessionStore({ lookup: (id) => o.devices.keyInfo(id), origins: o.origins, now })
  const log = o.log ?? (o.logFile ? authLog(o.logFile, now) : null)
  const lastSession = new Map<string, number>()
  const lastFail = new Map<string, { at: number; count: number }>()
  const lastLimited = new Map<string, number>()
  const onRevoked = (id: string) => sessions.dropDevice(id)
  o.devices.on('revoked', onRevoked)
  return {
    id: o.id,
    devices: o.devices,
    sessions,
    limiter: new RateLimiter(now),
    log,
    origins: o.origins,
    noteSession(deviceId, ip) {
      const t = now()
      if (t - (lastSession.get(deviceId) ?? -Infinity) < HOUR) return
      lastSession.set(deviceId, t)
      const d = o.devices.get(deviceId)
      log?.append({ event: 'session', deviceId, name: d?.name, kind: d?.kind, ...(ip ? { ip } : {}) })
    },
    noteSessionFail(ip, reason) {
      const t = now()
      const key = ip ? ipKey(ip) : '-'
      const f = lastFail.get(key)
      if (f && t - f.at < MIN) {
        f.count++
        return
      }
      lastFail.set(key, { at: t, count: 1 })
      if (lastFail.size > 10_000) lastFail.delete(lastFail.keys().next().value as string)
      log?.append({ event: 'session.fail', reason, count: f && t - f.at < 2 * MIN ? f.count : 1, ...(ip ? { ip } : {}) })
    },
    noteLimited(ip, reason) {
      const t = now()
      const key = `${reason}:${ipKey(ip)}`
      if (t - (lastLimited.get(key) ?? -Infinity) < 10 * MIN) return
      lastLimited.delete(key)
      lastLimited.set(key, t)
      if (lastLimited.size > 10_000) lastLimited.delete(lastLimited.keys().next().value as string)
      log?.append({ event: 'ratelimit', ip, reason })
    },
    dispose() {
      o.devices.off('revoked', onRevoked)
    }
  }
}

function principalOf(auth: Pick<BridgeAuth, 'devices'>, deviceId: string, scopes: readonly Scope[], via: Via): Principal | null {
  const d = auth.devices.get(deviceId)
  if (!d) return null
  return { kind: 'device', id: d.id, deviceId: d.id, scopes: new Set(scopes), via, machineId: d.kind === 'mac' ? (d.machineId ?? null) : null }
}

/** A short session token from `/api/auth/session` (§6.4). Works on every listener. */
export function sessionAuthenticator(auth: Pick<BridgeAuth, 'sessions' | 'devices'>): Authenticator {
  return {
    authenticate(req: http.IncomingMessage, via: Via) {
      return tokenPrincipal(auth, bearerOf(req), via)
    }
  }
}

export function tokenPrincipal(auth: Pick<BridgeAuth, 'sessions' | 'devices'>, token: string, via: Via): Principal | null {
  const s = token ? auth.sessions.verify(token) : null
  const p = s ? principalOf(auth, s.deviceId, s.scopes, via) : null
  return p && s ? { ...p, expiresAt: s.expiresAt } : null
}

/** A 0.3.0 phone's long-lived token: the tailnet listener only (D30). */
export function legacyAuthenticator(devices: DeviceStore): Authenticator {
  return {
    authenticate(req: http.IncomingMessage, via: Via) {
      return via === 'public' ? null : legacyPrincipal(devices, bearerOf(req), via)
    }
  }
}

export function legacyPrincipal(devices: DeviceStore, token: string, via: Via): Principal | null {
  if (via === 'public' || !token) return null
  const d = devices.verify(token)
  return d ? { kind: 'device', id: d.id, deviceId: d.id, scopes: new Set(d.scopes), via, machineId: null } : null
}
