import type { SkewReason, SyncVersion } from '../../shared/sync'
import type { SelectionHub } from './machine'
import type { ClientPair } from './pair'
import type { ConfigHub } from './config-sync'
import type { Change, ConflictRow, HistoryRow, PushResult, WireDoc } from './doc-store'
import { readRecord, type AppRecord, type AppSide } from './apps-sync'
import { encodeAsk, FILE_HEADER, type FileAsk, type TreeName } from './hub'
import type { MemoryHub } from './memory-sync'
import { LIVE_HOLD_MS, LIVE_TIMEOUT_MS, readLiveAnswer, readLiveAsk, type LiveHub } from './live'
import { shaOf, type Tree, type TreeAnswer, type WriteAnswer } from './tree'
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

export interface HubClient extends SelectionHub, ConfigHub, MemoryHub {
  history(path: string): Promise<HistoryRow[]>
  conflicts(since: number): Promise<ConflictRow[]>
  restore(path: string, rev: number): Promise<number | null>
  setMcpPlace(profile: string, server: string, place: 'everywhere' | 'here' | null): Promise<void>
  /** The VPS's side of a folder that both have (spec 2026-12-23). `list` gives null: an older VPS, which has none. */
  apps: AppSide
  /** Live data of the published apps, both ways. */
  live: LiveHub
  tree(name: TreeName): Omit<Tree, 'list'> & { list(): Promise<TreeAnswer | null> }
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
/** One file of up to 100 MB; the VPS's own limit for a request is 5 minutes. */
const FILE_TIMEOUT_MS = 300_000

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

  async function send(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number | undefined, ask?: FileAsk): Promise<Response> {
    const token = await bearer()
    try {
      return await f(`${origin}${path}`, {
        method,
        redirect: 'error',
        headers: {
          'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
          ...(ask ? { [FILE_HEADER]: encodeAsk(ask) } : {}),
          'x-nisso-sync': o.pair.token,
          'x-nisso-machine': o.self,
          'x-nisso-version': JSON.stringify(o.version()),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: body === undefined ? undefined : body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? o.timeoutMs ?? TIMEOUT_MS)
      })
    } catch (e) {
      throw new HubUnreachable(e instanceof Error ? e.name : 'network')
    }
  }

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs?: number, ask?: FileAsk): Promise<T & { time: number; bytes?: Buffer }> {
    const sent = now()
    let res = await send(method, path, body, timeoutMs, ask)
    // §8.3: one retry with a fresh session after a 401; a second 401 is "auth".
    if (res.status === 401 && o.auth) {
      o.auth.invalidate()
      res = await send(method, path, body, timeoutMs, ask)
      if (res.status === 401) throw new HubUnreachable('auth')
    }
    if (res.ok && res.headers?.get?.('content-type') === 'application/octet-stream') {
      try {
        const found = Buffer.from(await res.arrayBuffer())
        contact = now()
        return { time: contact, bytes: found } as T & { time: number; bytes: Buffer }
      } catch (e) {
        throw new HubUnreachable(e instanceof Error ? e.name : 'network')
      }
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

  const appOp = async (body: Record<string, unknown>): Promise<boolean> => (await call<{ ok: boolean }>('POST', '/api/sync/apps', body, BULK_TIMEOUT_MS)).ok

  return {
    apps: {
      records: async () => {
        const l = await call<{ records: unknown[]; removed: unknown[] }>('POST', '/api/sync/apps', { op: 'list' })
        return { records: l.records.map(readRecord).filter((x): x is AppRecord => x !== null), removed: l.removed.filter((x): x is string => typeof x === 'string') }
      },
      clear: (slug, n) => appOp({ op: 'clear', slug, n }),
      put: (record, expect) => appOp({ op: 'put', record, expect }),
      renumber: (slug, from, to, expect) => appOp({ op: 'renumber', slug, from, to, expect }),
      rename: (slug, to, expect) => appOp({ op: 'rename', slug, to, expect }),
      remove: (slug, expect) => appOp({ op: 'remove', slug, expect })
    },
    live: {
      async ask(ask) {
        try {
          return readLiveAnswer((await call<{ answer: unknown }>('POST', '/api/sync/live/ask', { ask }, LIVE_TIMEOUT_MS + 15_000)).answer)
        } catch {
          return null
        }
      },
      async next() {
        try {
          const { work } = await call<{ work: { id: string; ask: unknown } | null }>('POST', '/api/sync/live/next', {}, LIVE_HOLD_MS + 15_000)
          const ask = work && readLiveAsk(work.ask)
          return ask ? { id: String(work.id), ask } : null
        } catch (e) {
          if (e instanceof HubUnreachable && (e.reason === 'http 404' || e.reason === 'http 405')) return 'old'
          throw e
        }
      },
      async answer(id, answer) {
        await call('POST', '/api/sync/live/answer', { id, answer }, BULK_TIMEOUT_MS)
      }
    },
    async hello() {
      const r = await call<{ skew: SkewReason; version: SyncVersion; hub: string }>('POST', '/api/sync/hello', {})
      return { skew: r.skew ?? null, version: r.version, hub: r.hub }
    },
    clockOffset: () => offset,
    waiting: () => waiting,
    lastContact: () => contact,
    revoked: () => refused,
    now: () => now() + (offset ?? 0),
    tree: (name) => {
      const at = (what: string): string => `/api/sync/files/${name}/${what}`
      return {
        async list() {
          try {
            return (await call<{ list: TreeAnswer }>('GET', at('list'), undefined, FILE_TIMEOUT_MS)).list
          } catch (e) {
            // An older VPS has no such address, and says so in one of two ways.
            if (e instanceof HubUnreachable && (e.reason === 'http 404' || e.reason === 'http 405')) return null
            throw e
          }
        },
        async read(path, sha) {
          const r = await call('POST', at('read'), undefined, FILE_TIMEOUT_MS, { path, sha })
          // Changed or cut on the way: not that file.
          return r.bytes && shaOf(r.bytes) === sha ? r.bytes : null
        },
        write: async (path, data, sha, expect, when) => (await call<{ answer: WriteAnswer }>('POST', at('write'), data, FILE_TIMEOUT_MS, { path, sha, expect, at: when })).answer,
        trash: async (path, expect) => (await call<{ ok: boolean }>('POST', at('trash'), undefined, undefined, { path, sha: expect })).ok
      }
    },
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
