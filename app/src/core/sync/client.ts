import type { GatewayOwner, SkewReason, SyncVersion } from '../../shared/sync'
import type { GatewayHub, HandoverResult, PairingFile } from './gateway'
import type { ClientPair } from './pair'
import type { ConfigHub } from './config-sync'
import type { Change, ConflictRow, HistoryRow, PushResult, WireDoc } from './doc-store'
import type { MemoryHub } from './memory-sync'
import type { FilePush, MemChanges } from './memory-store'
import { AuthRefused, AuthUnreachable, type SessionSource } from '../auth/session-client'

/**
 * The Mac's side of the hub's HTTP routes (`/api/sync/*` on the VPS's tailnet https origin, spec 2026-12-12 §5.5).
 * Every request carries the sync token, this machine's id and its version (§12); every answer carries the hub's
 * time, from which the clock offset is measured (the midpoint of request and response, §12).
 */
export class HubUnreachable extends Error {
  constructor(readonly reason: string) {
    super(`sync hub unreachable: ${reason}`)
  }
}

/** Spec https pairing §8.3: the VPS refused this Mac's key (revoked): "This Mac was removed from the VPS – Repair". */
export class HubRevoked extends HubUnreachable {
  constructor() {
    // An unreachable hub to every loop (they queue and retry); the Mac's wiring tells the owner (`revoked()`).
    super('revoked')
  }
}

export class HubSkew extends Error {
  constructor(readonly skew: Exclude<SkewReason, null>, readonly hubVersion: SyncVersion | null) {
    super(`sync paused: ${skew} mismatch`)
  }
}

export interface HubClient extends GatewayHub, ConfigHub, MemoryHub {
  history(path: string): Promise<HistoryRow[]>
  conflicts(since: number): Promise<ConflictRow[]>
  restore(path: string, rev: number): Promise<number | null>
  setMcpPlace(profile: string, server: string, place: 'everywhere' | 'here' | null): Promise<void>
  hello(): Promise<{ skew: SkewReason; version: SyncVersion; hub: string }>
  /** The hub clock minus this machine's clock (ms), from the last answer; null before one. */
  clockOffset(): number | null
  /** The VPS's open inbox items at its last answer (§10), or null. */
  waiting(): number | null
  lastContact(): number | null
  /** Spec https pairing §8.3: the last call found this Mac's key refused by the VPS. */
  revoked?(): boolean
}

const TIMEOUT_MS = 10_000
/** A change set or a page of changes can be tens of MB over a slow uplink. */
const BULK_TIMEOUT_MS = 180_000

export function hubClient(o: {
  pair: ClientPair
  self: string
  version: () => SyncVersion
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** Spec https pairing §8.3: a device session for every call (the public path); absent = the sync token only (tailnet). */
  auth?: SessionSource | null
}): HubClient {
  const f = o.fetch ?? fetch
  const now = o.now ?? Date.now
  let offset: number | null = null
  let waiting: number | null = null
  let contact: number | null = null
  const origin = (() => {
    const u = new URL(o.pair.hubUrl)
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) throw new Error('sync hub must be https')
    return u.origin
  })()

  /** The session's bearer; a refused key is HubRevoked, an unreachable auth route is HubUnreachable. */
  let refused = false
  async function bearer(): Promise<string | null> {
    if (!o.auth) return null
    try {
      const t = await o.auth.token()
      refused = false
      return t
    } catch (e) {
      if (e instanceof AuthRefused) {
        refused = true
        throw new HubRevoked()
      }
      throw new HubUnreachable(e instanceof AuthUnreachable ? e.reason : 'auth')
    }
  }

  async function send(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number | undefined): Promise<Response> {
    const token = await bearer()
    try {
      return await f(`${origin}${path}`, {
        method,
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-nisso-sync': o.pair.token,
          'x-nisso-machine': o.self,
          'x-nisso-version': JSON.stringify(o.version()),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? o.timeoutMs ?? TIMEOUT_MS)
      })
    } catch (e) {
      throw new HubUnreachable(e instanceof Error ? e.name : 'network')
    }
  }

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs?: number): Promise<T & { time: number }> {
    const sent = now()
    let res = await send(method, path, body, timeoutMs)
    // §8.3: one retry with a fresh session after a 401; a second 401 is "auth".
    if (res.status === 401 && o.auth) {
      o.auth.invalidate()
      res = await send(method, path, body, timeoutMs)
      if (res.status === 401) throw new HubUnreachable('auth')
    }
    let data: Record<string, unknown> = {}
    try {
      data = (await res.json()) as Record<string, unknown>
    } catch {
      /* not JSON: judged by the status below */
    }
    const got = now()
    const w = Number.parseInt(res.headers?.get?.('x-nisso-waiting') ?? '', 10)
    if (Number.isFinite(w) && w >= 0) waiting = w
    if (typeof data.time === 'number') {
      offset = Math.round(data.time - (sent + got) / 2)
      contact = got
    }
    if (res.status === 409 && (data.skew === 'protocol' || data.skew === 'core')) throw new HubSkew(data.skew, (data.version as SyncVersion) ?? null)
    if (!res.ok) throw new HubUnreachable(`http ${res.status}`)
    return data as T & { time: number }
  }

  return {
    async hello() {
      const r = await call<{ skew: SkewReason; version: SyncVersion; hub: string }>('POST', '/api/sync/hello', {})
      return { skew: r.skew ?? null, version: r.version, hub: r.hub }
    },
    clockOffset: () => offset,
    waiting: () => waiting,
    lastContact: () => contact,
    revoked: () => refused,
    owners: async () => (await call<{ owners: GatewayOwner[] }>('GET', '/api/sync/gateway')).owners,
    claim: async (profile, platform) => (await call<{ owner: GatewayOwner }>('POST', '/api/sync/gateway/claim', { profile, platform })).owner,
    async handover(profile, platform, to, epoch): Promise<HandoverResult> {
      // Over HTTP the target is named relative to the two ends: the hub's machine or this one.
      const rel = to === o.self ? 'caller' : 'hub'
      return (await call<{ result: HandoverResult }>('POST', '/api/sync/gateway/handover', { profile, platform, to: rel, epoch })).result
    },
    release: async (profile, platform, epoch, pairing: PairingFile[]) =>
      (await call<{ owner: GatewayOwner | null }>('POST', '/api/sync/gateway/release', { profile, platform, epoch, pairing })).owner,
    force: async (profile, platform, epoch) => (await call<{ owner: GatewayOwner | null }>('POST', '/api/sync/gateway/force', { profile, platform, epoch })).owner,
    pairing: async (profile, platform) => (await call<{ pairing: PairingFile[] }>('POST', '/api/sync/gateway/pairing', { profile, platform })).pairing ?? [],
    now: () => now() + (offset ?? 0),
    push: async (at, files, ops) => (await call<{ result: PushResult }>('POST', '/api/sync/push', { at, files, ops }, BULK_TIMEOUT_MS)).result,
    changes: async (since) => {
      const r = await call<{ changes: Change[]; seq: number }>('GET', `/api/sync/changes?since=${encodeURIComponent(String(since))}`, undefined, BULK_TIMEOUT_MS)
      return { changes: r.changes ?? [], seq: r.seq ?? since }
    },
    doc: async (path) => (await call<{ doc: WireDoc | null }>('GET', `/api/sync/doc?path=${encodeURIComponent(path)}`, undefined, BULK_TIMEOUT_MS)).doc ?? null,
    memChanges: async (since, backend) => {
      const r = await call<MemChanges>('GET', `/api/sync/mem/changes?since=${encodeURIComponent(String(since))}&backend=${encodeURIComponent(backend)}`, undefined, BULK_TIMEOUT_MS)
      return { entries: r.entries ?? [], seq: r.seq ?? since, more: r.more === true, instance: r.instance, backends: r.backends ?? {} }
    },
    memPush: async (bot, items, backend) => {
      const r = await call<{ seq: number }>('POST', '/api/sync/mem/push', { bot, items, backend }, BULK_TIMEOUT_MS)
      return { seq: r.seq }
    },
    memFile: async (bot, name, text, baseRev) => (await call<{ result: FilePush }>('POST', '/api/sync/mem/file', { bot, name, text, baseRev })).result,
    mcpPlaces: async () => (await call<{ places: { profile: string; server: string; place: string }[] }>('GET', '/api/sync/mcp')).places ?? [],
    history: async (path) => (await call<{ history: HistoryRow[] }>('GET', `/api/sync/history?path=${encodeURIComponent(path)}`)).history ?? [],
    conflicts: async (since) => (await call<{ conflicts: ConflictRow[] }>('GET', `/api/sync/conflicts?since=${encodeURIComponent(String(since))}`)).conflicts ?? [],
    restore: async (path, rev) => (await call<{ rev: number | null }>('POST', '/api/sync/restore', { path, rev })).rev ?? null,
    async setMcpPlace(profile, server, place) {
      await call('POST', '/api/sync/mcp', { profile, server, place: place === 'here' ? o.self : place })
    },
    active: async () => (await call<{ active: { machine: string; epoch: number } | null }>('GET', '/api/sync/active')).active ?? null,
    setActive: async (machine) => {
      const to = machine === o.self ? 'caller' : machine === o.pair.hubId ? 'hub' : null
      if (!to) throw new Error('sync: unknown machine')
      return (await call<{ epoch: number }>('POST', '/api/sync/active', { to })).epoch
    }
  }
}
