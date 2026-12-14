/**
 * Shared memory (spec 2026-12-12 §7): the rows the nisso_memory plugin's `changes` lists and `apply` takes, and the
 * merge rules the hub uses. They mirror the plugin's (engine/plugins/nisso_memory/sync.py), so the hub's reference
 * copy and both machines' databases settle on the same row:
 *
 * - a retraction wins: `retracted_at` is set once and never cleared;
 * - an edit is "last save wins" by its time (`updated_at`, else `created_at`); a tie keeps the larger text (byte
 *   order, as Python compares strings);
 * - a vector is taken only for the same text, and only where the row has none.
 *
 * Daily-log rows never change once written. Times are unix seconds on the sender's clock until the client converts
 * them (hub time on the hub, §12).
 */

export interface MemoryRow {
  t: 'memory'
  uid: string
  origin: string
  agent_id: string
  content: string
  tier: string
  keywords: string | null
  source: string
  author: string | null
  created_at: number
  updated_at: number | null
  retracted_at: number | null
  supersedes: string[]
  embedding: string | null
  embedding_model: string | null
  log_uid: string | null
  seq?: number | null
}

export interface LogRow {
  t: 'log'
  uid: string
  origin: string
  agent_id: string
  date: string
  content: string
  kind: 'entry' | 'digest'
  created_at: number
  author: string | null
  seq?: number | null
}

export type MemItem = MemoryRow | LogRow

/** The engine's own memory files of a bot (§7.3), merged entry by entry. */
export const MEM_FILES = ['MEMORY.md', 'USER.md'] as const
export type MemFileName = (typeof MEM_FILES)[number]
/** The engine's entry separator at the pin (tools/memory_tool_store.py ENTRY_DELIMITER at a6d60eda). */
export const ENTRY_DELIMITER = '\n§\n'

const UID = /^[A-Za-z0-9_-]{8,64}$/

export function isMemItem(v: unknown): v is MemItem {
  if (!v || typeof v !== 'object') return false
  const i = v as Partial<MemItem>
  if ((i.t !== 'memory' && i.t !== 'log') || typeof i.uid !== 'string' || !UID.test(i.uid)) return false
  return typeof i.content === 'string' && typeof i.agent_id === 'string' && typeof i.created_at === 'number' && typeof i.origin === 'string'
}

const editTime = (r: MemoryRow): number => r.updated_at ?? r.created_at
const bytesCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))

/** The later save of one memory row (§7.2). Null when `cur` stays as it is. */
export function mergeMemory(cur: MemoryRow, inc: MemoryRow): MemoryRow | null {
  const incWins = editTime(inc) > editTime(cur) || (editTime(inc) === editTime(cur) && bytesCmp(inc.content, cur.content) > 0)
  const textOf = (r: MemoryRow) => `${r.content}\u0000${r.keywords ?? ''}`
  let out: MemoryRow = { ...cur }
  if (incWins && (inc.content !== cur.content || inc.tier !== cur.tier || inc.keywords !== cur.keywords)) {
    const sameText = textOf(inc) === textOf(cur)
    out = {
      ...cur,
      content: inc.content,
      tier: inc.tier,
      keywords: inc.keywords,
      updated_at: editTime(inc),
      supersedes: inc.supersedes.length ? inc.supersedes : cur.supersedes,
      embedding: inc.embedding ?? (sameText ? cur.embedding : null),
      embedding_model: inc.embedding ? inc.embedding_model : sameText ? cur.embedding_model : null
    }
  } else if (inc.embedding && !cur.embedding && textOf(inc) === textOf(cur)) {
    out = { ...cur, embedding: inc.embedding, embedding_model: inc.embedding_model }
  }
  if (out.retracted_at === null && inc.retracted_at !== null) out = { ...out, retracted_at: inc.retracted_at }
  if (!out.log_uid && inc.log_uid) out = { ...out, log_uid: inc.log_uid }
  const same = JSON.stringify({ ...out, seq: null }) === JSON.stringify({ ...cur, seq: null })
  return same ? null : out
}

/** Shifts a row's times by `deltaS` seconds (one machine's clock to the hub's and back, §12). */
export function shiftTimes<T extends MemItem>(i: T, deltaS: number): T {
  if (!deltaS) return i
  const at = (v: number | null): number | null => (v === null ? null : Math.max(0, v + deltaS))
  if (i.t === 'log') return { ...i, created_at: at(i.created_at) as number }
  return { ...i, created_at: at(i.created_at) as number, updated_at: at(i.updated_at), retracted_at: at(i.retracted_at) }
}

/** The engine's parse: stripped, non-empty entries, split on the full delimiter. */
export function memEntries(text: string): string[] {
  return text
    .replace(/^﻿/, '')
    .split(ENTRY_DELIMITER)
    .map((e) => e.trim())
    .filter(Boolean)
}

/**
 * §7.3: three-way merge of a memory file against the last synced version. Entries added on either side are kept, an
 * entry removed on either side is removed (an edited entry is a removal plus an addition). Order: the other side's,
 * then this side's additions.
 */
export function mergeMemFile(base: string, mine: string, theirs: string): string {
  const b = new Set(memEntries(base))
  const m = memEntries(mine)
  const ms = new Set(m)
  const removedHere = new Set([...b].filter((e) => !ms.has(e)))
  const out: string[] = []
  const seen = new Set<string>()
  for (const e of memEntries(theirs)) {
    if (removedHere.has(e) || seen.has(e)) continue
    seen.add(e)
    out.push(e)
  }
  for (const e of m) {
    if (b.has(e) || seen.has(e)) continue
    seen.add(e)
    out.push(e)
  }
  return out.join(ENTRY_DELIMITER)
}
