import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalizedError } from '../../shared/i18n/errors'
import { isMemoryProfile, type MemBank, type MemBucket, type MemDailyLog, type MemEntity, type MemGraph, type MemItem, type MemItemsQuery, type MemPage, type MemStats } from '../../shared/memory-view'

/** The read-only memory view of one backend (Settings › Memory). A bank is one memory store: a Hindsight bank, or
 * a profile's Nisso memory DB. */
export interface MemoryViewSource {
  kind: 'nisso' | 'hindsight'
  /** The type keys in display order (tiers or fact types). */
  types: readonly string[]
  dailyLogs: boolean
  banks(profile?: string): Promise<{ banks: MemBank[]; defaultBank: string | null }>
  stats(bank: string): Promise<MemStats>
  timeseries(bank: string, period: string): Promise<MemBucket[]>
  graph(bank: string, limit: number, minCount: number): Promise<MemGraph>
  entity(bank: string, id: string): Promise<MemEntity>
  items(bank: string, o: MemItemsQuery): Promise<MemPage>
  dailyLog(bank: string, date: string | null): Promise<{ dates: string[]; log: MemDailyLog | null }>
}

export const NISSO_TIERS = ['hot', 'warm', 'cold', 'shared'] as const

/** nisso_memory's DB of an engine home (nisso_memory/store.py db_path). */
export const nissoDbPath = (home: string): string => join(home, 'nisso_memory', 'memory.db')

/** Profile names are plain path segments; the bank of a profile is its name. */
const DATE = /^\d{4}-\d{2}-\d{2}$/
/** Keywords the store adds itself (the daily-log mirror and the built-in memory mirror): not entities. */
const SYSTEM_KEYWORDS = new Set(['daily-log', 'builtin-memory'])

type Row = Record<string, unknown>
const n = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0)
const iso = (sec: unknown): string | null => (typeof sec === 'number' && sec > 0 ? new Date(sec * 1000).toISOString() : null)
const pad = (x: number) => String(x).padStart(2, '0')
/** YYYY-MM-DD of a unix time in the process's (the install's) time zone. */
const dayOf = (sec: number): string => {
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const hhmm = (sec: number): string => {
  const d = new Date(sec * 1000)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const keywordsOf = (kw: unknown): string[] =>
  typeof kw === 'string'
    ? kw
        .split(',')
        .map((k) => k.trim().toLowerCase())
        .filter((k) => k && !SYSTEM_KEYWORDS.has(k) && !DATE.test(k))
    : []

/** FTS5 tokens like nisso_memory's search.fts_tokens: lowercased, punctuation to spaces, ≤ 20 tokens of ≤ 64 chars,
 * each quoted (so FTS5 operators are plain terms) with a prefix `*`. */
export function ftsTokens(q: string): string[] {
  const s = (q ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]|_/gu, ' ').trim()
  if (!s) return []
  return s
    .split(/\s+/)
    .slice(0, 20)
    .map((t) => `"${t.slice(0, 64)}"*`)
}

/** Opens a home's DB read-only for one call; a missing DB gives null (an empty view, not an error). */
function withDb<T>(file: string, fn: (db: DatabaseSync) => T, empty: () => T): T {
  if (!fs.existsSync(file)) return empty()
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    return fn(db)
  } finally {
    db.close()
  }
}

const all = (db: DatabaseSync, sql: string, ...p: (string | number | null)[]): Row[] => db.prepare(sql).all(...p) as Row[]
const one = (db: DatabaseSync, sql: string, ...p: (string | number | null)[]): Row => (db.prepare(sql).get(...p) as Row | undefined) ?? {}

/** The embedder identity the provider last ran with (meta.embedder_identity) and the live rows without its vector. */
function embedderOf(db: DatabaseSync): { identity: string | null; pending: number } {
  let identity: string | null = null
  try {
    const v = one(db, "SELECT value FROM meta WHERE key = 'embedder_identity'").value
    identity = typeof v === 'string' && v ? v : null
  } catch {
    identity = null
  }
  if (!identity || identity === 'none') return { identity, pending: 0 }
  const pending = n(one(db, 'SELECT count(*) AS c FROM memories WHERE retracted_at IS NULL AND (embedding_model IS NULL OR embedding_model != ?)', identity).c)
  return { identity, pending }
}

/** Nisso memory's embedder status of one home (EngineInfo.embedder), or null when it has no DB yet. */
export function nissoEmbedderStatus(home: string): { identity: string | null; pending: number } | null {
  return withDb(nissoDbPath(home), embedderOf, () => null)
}

/** The id of a home's Nisso memory database, which a share's rules name (nisso_memory/store.py). Null without one: no
 * database yet, or one the engine has not opened since the app got sharing. */
export function nissoDbId(home: string): string | null {
  const read = (db: DatabaseSync): string | null => {
    try {
      const id = one(db, "SELECT value FROM meta WHERE key = 'db_id'").value
      return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : null
    } catch {
      return null
    }
  }
  return withDb(nissoDbPath(home), read, () => null)
}

interface KeywordIndex {
  mentions: Map<string, number>
  first: Map<string, number>
  last: Map<string, number>
  pairs: Map<string, number>
}

function keywordIndex(db: DatabaseSync): KeywordIndex {
  const idx: KeywordIndex = { mentions: new Map(), first: new Map(), last: new Map(), pairs: new Map() }
  for (const r of all(db, 'SELECT keywords, created_at FROM memories WHERE retracted_at IS NULL AND keywords IS NOT NULL')) {
    const kws = [...new Set(keywordsOf(r.keywords))]
    const at = n(r.created_at)
    for (const k of kws) {
      idx.mentions.set(k, (idx.mentions.get(k) ?? 0) + 1)
      idx.first.set(k, Math.min(idx.first.get(k) ?? at, at))
      idx.last.set(k, Math.max(idx.last.get(k) ?? at, at))
    }
    for (let i = 0; i < kws.length; i++)
      for (let j = i + 1; j < kws.length; j++) {
        const key = kws[i] < kws[j] ? `${kws[i]}\u0000${kws[j]}` : `${kws[j]}\u0000${kws[i]}`
        idx.pairs.set(key, (idx.pairs.get(key) ?? 0) + 1)
      }
  }
  return idx
}

/**
 * The Nisso memory view: reads each profile's `nisso_memory/memory.db` read-only (node:sqlite `readOnly`, opened per
 * call and closed after), never writes. Tiers are the types; keywords are the entities and their co-occurrence on a
 * row is the graph; daily logs are the documents; live rows without a vector of the current embedder are pending.
 */
export function nissoViewSource(o: { profileDir(p: string): string }): MemoryViewSource {
  const dbOf = (bank: string): string => {
    if (!isMemoryProfile(bank)) throw new LocalizedError('hindsight.invalidBank')
    return nissoDbPath(o.profileDir(bank))
  }
  const emptyStats = (): MemStats => ({ memories: 0, links: 0, documents: 0, byType: Object.fromEntries(NISSO_TIERS.map((t) => [t, 0])), lastWriteAt: null, pending: 0 })

  return {
    kind: 'nisso',
    types: NISSO_TIERS,
    dailyLogs: true,
    async banks(profile = 'default') {
      const bank = isMemoryProfile(profile) ? profile : 'default'
      const r = withDb(
        dbOf(bank),
        (db) => one(db, 'SELECT count(*) AS c, max(coalesce(updated_at, created_at)) AS w FROM memories WHERE retracted_at IS NULL'),
        () => ({ c: 0, w: null }) as Row
      )
      return { banks: [{ id: bank, name: bank, factCount: n(r.c), lastWriteAt: iso(r.w) }], defaultBank: bank }
    },
    async stats(bank) {
      return withDb(
        dbOf(bank),
        (db) => {
          const byType = emptyStats().byType
          for (const r of all(db, 'SELECT tier, count(*) AS c FROM memories WHERE retracted_at IS NULL GROUP BY tier')) byType[String(r.tier)] = n(r.c)
          const live = Object.values(byType).reduce((a, x) => a + x, 0)
          const w = one(db, 'SELECT max(coalesce(updated_at, created_at)) AS w FROM memories WHERE retracted_at IS NULL').w
          return {
            memories: live,
            links: keywordIndex(db).pairs.size,
            documents: n(one(db, 'SELECT count(*) AS c FROM daily_logs').c),
            byType,
            lastWriteAt: iso(w),
            pending: embedderOf(db).pending
          }
        },
        emptyStats
      )
    },
    async timeseries(bank, period) {
      const days = /^\d{1,3}d$/.test(period) ? Math.max(1, Number(period.slice(0, -1))) : 30
      const now = Math.floor(Date.now() / 1000)
      const buckets: MemBucket[] = []
      const at = new Map<string, MemBucket>()
      for (let i = days - 1; i >= 0; i--) {
        const day = dayOf(now - i * 86400)
        if (at.has(day)) continue
        const b = { time: day, counts: Object.fromEntries(NISSO_TIERS.map((t) => [t, 0])) as Record<string, number> }
        buckets.push(b)
        at.set(day, b)
      }
      withDb(
        dbOf(bank),
        (db) => {
          for (const r of all(db, 'SELECT tier, created_at FROM memories WHERE retracted_at IS NULL AND created_at >= ?', now - days * 86400 - 86400)) {
            const b = at.get(dayOf(n(r.created_at)))
            if (b) b.counts[String(r.tier)] = (b.counts[String(r.tier)] ?? 0) + 1
          }
        },
        () => undefined
      )
      return buckets
    },
    async graph(bank, limit, minCount) {
      return withDb(
        dbOf(bank),
        (db) => {
          const idx = keywordIndex(db)
          const max = Math.max(10, Math.min(800, Math.round(Number(limit) || 300)))
          const min = Math.max(1, Math.round(Number(minCount) || 1))
          const nodes = [...idx.mentions.entries()]
            .filter(([, m]) => m >= min)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, max)
            .map(([k, m]) => ({ id: k, label: k, mentions: m }))
          const ids = new Set(nodes.map((x) => x.id))
          const edges = [...idx.pairs.entries()]
            .map(([key, w]) => {
              const [source, target] = key.split('\u0000')
              return { source, target, weight: w }
            })
            .filter((e) => ids.has(e.source) && ids.has(e.target))
          return { nodes, edges, totalEntities: idx.mentions.size }
        },
        () => ({ nodes: [], edges: [], totalEntities: 0 })
      )
    },
    async entity(bank, id) {
      const key = String(id ?? '').toLowerCase()
      if (!key || key.length > 200) throw new LocalizedError('common.invalidId')
      return withDb(
        dbOf(bank),
        (db) => {
          const idx = keywordIndex(db)
          return { id: key, name: key, mentions: idx.mentions.get(key) ?? 0, firstSeen: iso(idx.first.get(key)), lastSeen: iso(idx.last.get(key)) }
        },
        () => ({ id: key, name: key, mentions: 0, firstSeen: null, lastSeen: null })
      )
    },
    async items(bank, q) {
      const limit = Math.max(1, Math.min(200, Math.round(Number(q.limit) || 50)))
      const offset = Math.max(0, Math.round(Number(q.offset) || 0))
      const tier = typeof q.type === 'string' && (NISSO_TIERS as readonly string[]).includes(q.type) ? q.type : null
      const entity = typeof q.entityId === 'string' && q.entityId ? q.entityId.toLowerCase() : null
      const text = typeof q.q === 'string' ? q.q.slice(0, 300) : ''
      return withDb(
        dbOf(bank),
        (db) => {
          const base = 'FROM memories m WHERE m.retracted_at IS NULL' + (tier ? ' AND m.tier = ?' : '')
          const args: (string | number)[] = tier ? [tier] : []
          let rows: Row[]
          const tokens = ftsTokens(text)
          if (tokens.length) {
            // Strict (every token) first, then relaxed (any token of two or more characters), like memory_search.
            const run = (expr: string) =>
              expr ? all(db, `SELECT m.* ${base} AND m.id IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) ORDER BY m.created_at DESC, m.id DESC`, ...args, expr) : []
            rows = run(tokens.join(' '))
            if (!rows.length) rows = run(tokens.filter((t) => t.length > 4).join(' OR '))
          } else {
            rows = all(db, `SELECT m.* ${base} ORDER BY m.created_at DESC, m.id DESC`, ...args)
          }
          if (entity) rows = rows.filter((r) => keywordsOf(r.keywords).includes(entity))
          const items: MemItem[] = rows.slice(offset, offset + limit).map((r) => ({
            id: String(r.id),
            text: String(r.content ?? ''),
            when: null,
            involving: null,
            type: String(r.tier ?? ''),
            date: iso(r.created_at),
            entities: keywordsOf(r.keywords),
            author: typeof r.author === 'string' ? r.author : null
          }))
          return { items, total: rows.length }
        },
        () => ({ items: [], total: 0 })
      )
    },
    async dailyLog(bank, date) {
      if (date !== null && !DATE.test(String(date))) throw new LocalizedError('common.invalidId')
      return withDb(
        dbOf(bank),
        (db) => {
          const dates = all(db, 'SELECT DISTINCT date FROM daily_logs ORDER BY date DESC LIMIT 366').map((r) => String(r.date))
          const day = date ?? dates[0] ?? null
          if (!day) return { dates, log: null }
          const entries = all(db, "SELECT content, kind, created_at FROM daily_logs WHERE date = ? ORDER BY kind = 'digest', created_at, id", day).map((r) => ({
            time: hhmm(n(r.created_at)),
            content: String(r.content ?? ''),
            kind: r.kind === 'digest' ? ('digest' as const) : ('entry' as const)
          }))
          return { dates, log: { date: day, entries } }
        },
        () => ({ dates: [], log: null })
      )
    }
  }
}
