import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FactType, HsBank, HsBucket, HsEntity, HsGraph, HsMemory, HsMemoryPage, HsStats } from '../../shared/hindsight'
import { LocalizedError } from '../../shared/i18n/errors'
import type { HindsightConfig } from '../engine/types'
import { currentEngine } from '../engine/current'

/**
 * Read-only client for the local Hindsight memory server (the engine `hindsight` memory provider).
 * Address and bank come from the profile's `hindsight/config.json` (`api_url`, `bank_id`).
 */
const DEFAULT_URL = 'http://127.0.0.1:8888'
const TIMEOUT_MS = 20_000
const PAGE = 200
const MAX_ITEMS = 20_000

export type { HindsightConfig }

export async function readHindsightConfig(profile = 'default', home = currentEngine().home()): Promise<HindsightConfig> {
  const dir = profile && profile !== 'default' ? join(home, 'profiles', profile) : home
  for (const file of [join(dir, 'hindsight', 'config.json'), join(home, 'hindsight', 'config.json')]) {
    try {
      const c = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
      const apiUrl = typeof c.api_url === 'string' && /^https?:\/\//.test(c.api_url) ? c.api_url.replace(/\/+$/, '') : DEFAULT_URL
      return { apiUrl, bankId: typeof c.bank_id === 'string' && c.bank_id ? c.bank_id : null }
    } catch {
      /* next */
    }
  }
  return { apiUrl: DEFAULT_URL, bankId: null }
}

const BANK = /^[A-Za-z0-9_.-]{1,120}$/
const ID = /^[A-Za-z0-9_.:-]{1,200}$/
const bankPath = (bank: string) => {
  if (!BANK.test(bank)) throw new LocalizedError('hindsight.invalidBank')
  return `/v1/default/banks/${encodeURIComponent(bank)}`
}

export class HindsightClient {
  constructor(
    private readonly config: () => Promise<HindsightConfig> = () => currentEngine().hindsight('default'),
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  private async req<T>(method: 'GET' | 'POST' | 'DELETE', path: string, query?: Record<string, string | number | undefined>, body?: unknown): Promise<T> {
    const { apiUrl } = await this.config()
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== '') qs.append(k, String(v))
    const url = `${apiUrl}${path}${qs.size ? `?${qs}` : ''}`
    let res: Response
    try {
      res = await this.fetchFn(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
    } catch {
      // Built-in: the app runs Hindsight itself, so the way out is the engine restart, not a container.
      throw new LocalizedError(currentEngine().mode === 'builtin' ? 'hindsight.unreachableBuiltin' : 'hindsight.unreachable')
    }
    if (!res.ok) throw new LocalizedError('hindsight.http', { status: res.status })
    return (await res.json()) as T
  }

  /** Store memories (async ingestion on the Hindsight side). */
  async retain(
    bank: string,
    items: { content: string; context?: string; document_id?: string; metadata?: Record<string, string>; timestamp?: string }[]
  ): Promise<void> {
    await this.req('POST', `${bankPath(bank)}/memories`, undefined, { items, async: true })
  }

  /** Banks plus the one this profile writes to. */
  async banks(profile = 'default'): Promise<{ banks: HsBank[]; defaultBank: string | null }> {
    const [r, cfg] = await Promise.all([this.req<{ banks?: any[] }>('GET', '/v1/default/banks'), readHindsightConfig(profile)])
    const banks = (Array.isArray(r?.banks) ? r.banks : []).map((b) => ({
      id: str(b?.bank_id), name: str(b?.name) || str(b?.bank_id), factCount: num(b?.fact_count), lastWriteAt: strOrNull(b?.last_write_at)
    })).filter((b) => b.id)
    return { banks, defaultBank: cfg.bankId }
  }
  async stats(bank: string): Promise<HsStats> {
    const r = await this.req<any>('GET', `${bankPath(bank)}/stats`)
    const t = r?.nodes_by_fact_type ?? {}
    return {
      memories: num(r?.total_nodes), links: num(r?.total_links), documents: num(r?.total_documents),
      byType: { world: num(t.world), experience: num(t.experience), observation: num(t.observation) },
      lastWriteAt: strOrNull(r?.last_memory_write_at), pending: num(r?.pending_operations)
    }
  }
  async timeseries(bank: string, period: string): Promise<HsBucket[]> {
    const r = await this.req<any>('GET', `${bankPath(bank)}/stats/memories-timeseries`, { period: /^\d{1,3}d$/.test(period) ? period : '30d' })
    return (Array.isArray(r?.buckets) ? r.buckets : []).map((b: any) => ({ time: str(b?.time), counts: { world: num(b?.world), experience: num(b?.experience), observation: num(b?.observation) } }))
  }
  async entityGraph(bank: string, limit: number, minCount: number): Promise<HsGraph> {
    const r = await this.req<any>('GET', `${bankPath(bank)}/entities/graph`, { limit: clamp(limit, 10, 800), min_count: clamp(minCount, 1, 100000) })
    const nodes = (Array.isArray(r?.nodes) ? r.nodes : []).map((n: any) => ({ id: str(n?.data?.id), label: str(n?.data?.label), mentions: num(n?.data?.mentionCount) })).filter((n: HsGraphNodeLike) => n.id)
    const ids = new Set(nodes.map((n: HsGraphNodeLike) => n.id))
    const edges = (Array.isArray(r?.edges) ? r.edges : [])
      .map((e: any) => ({ source: str(e?.data?.source), target: str(e?.data?.target), weight: num(e?.data?.weight) }))
      .filter((e: { source: string; target: string }) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
    return { nodes, edges, totalEntities: num(r?.total_entities) }
  }
  async entity(bank: string, id: string): Promise<HsEntity> {
    if (!ID.test(id)) throw new LocalizedError('common.invalidId')
    const r = await this.req<any>('GET', `${bankPath(bank)}/entities/${encodeURIComponent(id)}`)
    return { id: str(r?.id), name: str(r?.canonical_name), mentions: num(r?.mention_count), firstSeen: strOrNull(r?.first_seen), lastSeen: strOrNull(r?.last_seen) }
  }
  async memories(bank: string, o: { type?: string; q?: string; entityId?: string; limit?: number; offset?: number }): Promise<HsMemoryPage> {
    if (o.entityId && !ID.test(o.entityId)) throw new LocalizedError('common.invalidId')
    const type = o.type && /^(world|experience|observation)$/.test(o.type) ? o.type : undefined
    const r = await this.req<any>('GET', `${bankPath(bank)}/memories/list`, {
      type, q: o.q?.slice(0, 300), entity_id: o.entityId, limit: clamp(o.limit ?? 50, 1, 200), offset: Math.max(0, o.offset ?? 0)
    })
    return { items: (Array.isArray(r?.items) ? r.items : []).map(toMemory), total: num(r?.total) }
  }
  /** A page of facts with the text as the server has it; `memories` takes it apart for the screen. Throws
   * `hindsight.badAnswer` for an answer that is no such page, which must not look like an empty bank. */
  async facts(bank: string, o: { type: string; limit: number; offset: number }): Promise<{ items: { id: string; text: string; date: string | null }[]; total: number }> {
    const r = await this.req<any>('GET', `${bankPath(bank)}/memories/list`, o)
    if (!Array.isArray(r?.items) || !Number.isFinite(r.total)) throw new LocalizedError('hindsight.badAnswer')
    const items = r.items.map((m: any) => ({ id: str(m?.id), text: str(m?.text), date: strOrNull(m?.mentioned_at) ?? strOrNull(m?.date) }))
    return { items, total: r.total }
  }
  /** Every page of a list, in the server's order. An answer that is no page is an error, never the end. */
  private async pages(path: string, query: Record<string, string | number>): Promise<any[]> {
    const out: any[] = []
    for (let offset = 0; ; offset += PAGE) {
      const r = await this.req<any>('GET', path, { ...query, limit: PAGE, offset })
      if (!Array.isArray(r?.items)) throw new LocalizedError('hindsight.badAnswer')
      out.push(...r.items)
      if (r.items.length < PAGE) return out
      if (out.length >= MAX_ITEMS) throw new LocalizedError('hindsight.badAnswer')
    }
  }
  /** The documents that carry `tag` (among others, such as the session's), newest first. */
  async taggedDocuments(bank: string, tag: string): Promise<{ id: string; date: string | null }[]> {
    const items = await this.pages(`${bankPath(bank)}/documents`, { tags: tag, tags_match: 'all_strict' })
    // Only what really carries the tag: a server that ignored the filter must not hand over the owner's documents.
    if (items.some((d) => !Array.isArray(d?.tags) || !d.tags.includes(tag))) throw new LocalizedError('hindsight.badAnswer')
    return items
      .map((d) => ({ id: str(d?.id), date: strOrNull(d?.updated_at) ?? strOrNull(d?.created_at) }))
      .filter((d) => ID.test(d.id))
  }
  /** What was learnt from a document: its facts, not the observations drawn from many. */
  async documentFacts(bank: string, document: string): Promise<{ id: string; text: string }[]> {
    if (!ID.test(document)) throw new LocalizedError('common.invalidId')
    const items = await this.pages(`${bankPath(bank)}/memories/list`, { document_id: document })
    // Nothing of another document: those facts may be the owner's.
    if (items.some((m) => m?.document_id !== document)) throw new LocalizedError('hindsight.badAnswer')
    return items.filter((m) => m?.fact_type !== 'observation').map((m) => ({ id: str(m?.id), text: toMemory(m).text }))
  }
  /** Removes a document with what was learnt from it, and first the observations drawn from its facts. Whether 0.9.1
   * would drop those with the document was not seen: its consolidation had not run in the real test (plan, Task 5). */
  async forgetDocument(bank: string, document: string): Promise<void> {
    for (const f of await this.documentFacts(bank, document)) {
      if (ID.test(f.id)) await this.req('DELETE', `${bankPath(bank)}/memories/${encodeURIComponent(f.id)}/observations`)
    }
    await this.req('DELETE', `${bankPath(bank)}/documents/${encodeURIComponent(document)}`)
  }
  /** Whether the bank has what was once retained with this `document_id`. */
  async hasDocument(bank: string, id: string): Promise<boolean> {
    try {
      await this.req('GET', `${bankPath(bank)}/documents/${encodeURIComponent(id)}`)
      return true
    } catch (e) {
      if (e instanceof LocalizedError && e.params.status === 404) return false
      throw e
    }
  }
}

type HsGraphNodeLike = { id: string }
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** "fact | When: 2026-11-24 | Involving: Anna (user) | extra" -> text + when + involving. */
export function toMemory(m: any): HsMemory {
  const parts = str(m?.text).split(' | ')
  let when: string | null = null, involving: string | null = null
  const rest: string[] = []
  for (const p of parts) {
    if (p.startsWith('When: ')) when = p.slice(6)
    else if (p.startsWith('Involving: ')) involving = p.slice(11)
    else rest.push(p)
  }
  const type = str(m?.fact_type) as FactType
  return {
    id: str(m?.id), text: rest.join(' · '), when, involving, type,
    date: strOrNull(m?.mentioned_at) ?? strOrNull(m?.date),
    entities: str(m?.entities).split(',').map((e) => e.trim()).filter(Boolean)
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(n) || lo)))
