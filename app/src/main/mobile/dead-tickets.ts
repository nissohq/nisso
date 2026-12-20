import { createHash } from 'node:crypto'

/**
 * Which unknown app tickets each source has sent lately, so that one dead ticket (a page open across a restart of the
 * bridge, or past its tombstone) counts against its source once an hour, while 30 different wrong ones still block it.
 * Bounded for the public listener, where anybody can be a new source: 40 per source (only 30 can count before the
 * block), 50,000 in all, an hour each. Only the first 16 bytes of each ticket's SHA-256 are kept, never the ticket.
 */
export const DEAD_TICKETS_PER_SOURCE = 40
export const DEAD_TICKETS_TOTAL = 50_000
export const DEAD_TICKET_MS = 60 * 60_000

export interface DeadTicketMemory {
  /** True the first time this source sends this unknown ticket (within an hour): then it counts as a guess. */
  newGuess(source: string, ticket: string): boolean
  /** Entries held in all (tests). */
  size(): number
  /** Entries held for one source (tests). */
  sizeOf(source: string): number
  /** Sources held (tests). */
  sources(): number
}

export function createDeadTicketMemory(o: { now?: () => number; perSource?: number; total?: number; ttlMs?: number } = {}): DeadTicketMemory {
  const now = o.now ?? Date.now
  const perSource = o.perSource ?? DEAD_TICKETS_PER_SOURCE
  const most = o.total ?? DEAD_TICKETS_TOTAL
  const ttl = o.ttlMs ?? DEAD_TICKET_MS
  /** Least recently touched source first; inside a source, oldest entry first (entries are never updated). */
  const bySource = new Map<string, Map<string, number>>()
  let total = 0

  /** Drops the source's entries older than an hour, and the source itself when none is left. */
  const prune = (source: string, mine: Map<string, number>, at: number): void => {
    for (const [k, t] of mine) {
      if (t + ttl > at) break
      mine.delete(k)
      total--
    }
    if (!mine.size) bySource.delete(source)
  }

  return {
    newGuess(source, ticket) {
      const at = now()
      const key = createHash('sha256').update(ticket, 'utf8').digest().subarray(0, 16).toString('base64')
      let mine = bySource.get(source)
      if (mine) {
        prune(source, mine, at)
        if (mine.has(key)) return false
      }
      mine = bySource.get(source) ?? new Map<string, number>()
      // Touched: it moves to the newest end.
      bySource.delete(source)
      bySource.set(source, mine)
      mine.set(key, at)
      total++
      for (const k of mine.keys()) {
        if (mine.size <= perSource) break
        mine.delete(k)
        total--
      }
      // Over the cap: from the least recently touched source on, its old entries go, then the source itself, until it
      // fits (each source is visited once, so a flood costs little per request).
      for (const [s, m] of bySource) {
        if (total <= most || s === source) break
        prune(s, m, at)
        if (total <= most) break
        bySource.delete(s)
        total -= m.size
      }
      return true
    },
    size: () => total,
    sizeOf: (source) => bySource.get(source)?.size ?? 0,
    sources: () => bySource.size
  }
}
