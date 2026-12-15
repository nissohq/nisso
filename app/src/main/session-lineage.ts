import type { SessionOrigin } from '../shared/chat'
import { EngineHttpError, type EngineHttp } from './engine-api/http'

export type SessionGet = Pick<EngineHttp, 'get'>['get']

/** The fields of a stored session that say where it comes from. */
export interface LineageRow {
  id?: string
  source?: string | null
  parent_session_id?: string | null
  end_reason?: string | null
  _branched_from?: unknown
  _reset_from?: unknown
  /** JSON text; a list row has none. */
  model_config?: unknown
  /** JSON text: the platform and the chat it runs in. */
  origin_json?: unknown
}

/** Compression chains have no useful bound; the engine's own cap only stops a corrupt parent cycle. */
const MAX_HOPS = 1000
/** The engine's largest page of the session list, and how many of them are read to find one conversation. */
const PAGE = 100
const MAX_PAGES = 20

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function field(json: unknown, name: string): string {
  try {
    return text(JSON.parse(text(json) || '{}')?.[name])
  } catch {
    return ''
  }
}

/** The engine lists and deletes a chat of its own machine as one conversation also after /new; one on a messaging platform not. */
const isLocal = (r: LineageRow): boolean => field(r.origin_json, 'platform') === 'local'

/** The conversation went on under a newer id. */
export const wentOn = (r: LineageRow): boolean => r.end_reason === 'compression' || (r.end_reason === 'session_reset' && isLocal(r))

/** The conversation that this one, a sub-agent's, was started from; null for any other. */
function delegatedFrom(r: LineageRow): string | null {
  const parent = text(r.parent_session_id)
  return parent && (r.source === 'tool' || parent === field(r.model_config, '_delegate_from')) ? parent : null
}

/**
 * What the row alone says of where it comes from. Null: it is a conversation of its own (also a sub-agent's and the one
 * after /new on a messaging platform, which have a parent too). Undefined: only the parent's row can tell. A mark counts
 * only when it names the row's own parent: compression copies the marks to every continuation.
 */
export function rowOrigin(r: LineageRow): SessionOrigin | null | undefined {
  const parent = text(r.parent_session_id)
  const branched = text(r._branched_from)
  const reset = text(r._reset_from)
  if (delegatedFrom(r)) return null
  if (parent && parent === reset) return isLocal(r) ? { id: parent, branch: false } : null
  if (branched && (!parent || parent === branched)) return { id: branched, branch: true }
  if (!parent) return null
  return branched || reset ? { id: parent, branch: false } : undefined
}

/** Reads the sessions of one bot, each at most once. A session that is not there reads as null; any other failure rejects. */
export class SessionWalk {
  private readonly rows = new Map<string, Promise<LineageRow | null>>()

  constructor(
    private readonly get: SessionGet,
    private readonly profile: string
  ) {}

  private row(id: string): Promise<LineageRow | null> {
    let r = this.rows.get(id)
    if (!r) {
      r = this.get<LineageRow>(`/api/sessions/${encodeURIComponent(id)}`, { profile: this.profile }).then(
        // The engine also answers to the beginning of an id.
        (x) => (x && typeof x === 'object' && x.id === id ? x : null),
        (e) => {
          if (e instanceof EngineHttpError && e.status === 404) return null
          throw e
        }
      )
      this.rows.set(id, r)
    }
    return r
  }

  /** Null: it comes from no other, as far as the engine knows. Undefined: it is not there (yet). */
  async origin(id: string): Promise<SessionOrigin | null | undefined> {
    const r = await this.row(id)
    if (!r) return undefined
    const own = rowOrigin(r)
    if (own !== undefined) return own
    const parent = text(r.parent_session_id)
    const end = (await this.row(parent))?.end_reason
    if (end === 'compression') return { id: parent, branch: false }
    // Branches from before the engine marked them.
    return end === 'branched' ? { id: parent, branch: true } : null
  }

  /** The conversation that the owner sees: of a sub-agent's, the one that it works for. */
  async visible(id: string): Promise<string> {
    const seen = new Set([id])
    for (;;) {
      const r = await this.row(id)
      const parent = r && delegatedFrom(r)
      if (!parent || seen.has(parent)) return id
      seen.add((id = parent))
    }
  }

  /** This id and the older ones of the same conversation, newest first. */
  async older(id: string): Promise<string[]> {
    const chain = [id]
    for (let i = 0; i < MAX_HOPS; i++) {
      const o = await this.origin(chain[chain.length - 1])
      if (!o || o.branch || chain.includes(o.id)) break
      chain.push(o.id)
    }
    return chain
  }

  /** The ids from the live one down to this conversation's first, when the engine went on under another id; else null. */
  async newer(id: string): Promise<string[] | null> {
    const r = await this.row(id)
    if (!r || !wentOn(r)) return null
    const chain = r.end_reason === 'compression' ? await this.searched(id) : null
    const last = chain ? await this.row(chain[0]) : r
    // The search leaves out what /new ended.
    return last && isLocal(last) && (!chain || wentOn(last)) ? ((await this.listed(id)) ?? chain) : chain
  }

  private async searched(id: string): Promise<string[] | null> {
    const found = await this.get<{ results?: { session_id?: unknown }[] }>('/api/sessions/search', { q: id, limit: 5, profile: this.profile })
    for (const r of found?.results ?? []) {
      const tip = text(r?.session_id)
      if (!tip || tip === id) continue
      const chain = await this.older(tip)
      if (chain.includes(id)) return chain
    }
    return null
  }

  /** The list has no filter for it, but it names every id of a conversation. */
  private async listed(id: string): Promise<string[] | null> {
    const seen = new Set<string>()
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await this.get<{ sessions?: { id?: unknown; _lineage_ids?: unknown }[] }>('/api/sessions', {
        profile: this.profile,
        order: 'recent',
        archived: 'include',
        limit: PAGE,
        offset: i * PAGE
      })
      const fresh = (page?.sessions ?? []).filter((s) => !seen.has(text(s.id)))
      for (const s of fresh) {
        const tip = text(s.id)
        const ids = Array.isArray(s._lineage_ids) ? s._lineage_ids.map(text).filter(Boolean) : []
        if (tip && tip !== id && ids.includes(id)) return [tip, ...ids.filter((x) => x !== tip).reverse()]
        seen.add(tip)
      }
      // Pinned ones are on every page.
      if (!fresh.length) return null
    }
    return null
  }
}

/**
 * Every stored id of the conversation `sessionId` belongs to. When the context fills, the engine compresses
 * and continues under a NEW id (`parent_session_id` = the previous one, which ends with
 * `end_reason='compression'`); kanban cards keep the id that was current when they were made.
 *
 * Up: parent links while the parent ended by compression, or by /new in a local chat (a branch and a messaging
 * chat's reset child are separate conversations, so the walk stops there). Down: the gateway's id search returns the
 * live tip of the chain, accepted only if walking up from it reaches `sessionId`; past a /new, the session list. Any failure keeps what is known,
 * at least `[sessionId]`.
 */
export async function sessionLineage(get: SessionGet, sessionId: string, profile: string): Promise<string[]> {
  const lenient = (async (path: string, q?: never) => get(path, q).catch(() => null)) as SessionGet
  const walk = new SessionWalk(lenient, profile)
  const ids = new Set(await walk.older(sessionId))
  for (const id of (await walk.newer(sessionId)) ?? []) ids.add(id)
  return [...ids]
}
