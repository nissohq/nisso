/** Provider-neutral types of the read-only memory view (Settings › Memory): the built-in engine's Nisso memory
 * (SQLite) or a Hindsight server. `byType` and bucket `counts` are keyed by tier (hot/warm/cold/shared) or by
 * Hindsight's fact type (world/experience/observation): the renderer shows whatever keys arrive. */

/** A profile (engine home) name as the memory code accepts it: one plain path segment, so a profile can never leave
 * the profiles dir. The single rule for the memory store, the move, the view and the engine config (review minor). */
export const MEMORY_PROFILE = /^[A-Za-z0-9_-]{1,64}$/
export const isMemoryProfile = (name: string): boolean => MEMORY_PROFILE.test(name)

/** Which store the view shows; null: no memory (the backend is `none`). */
export type MemViewKind = 'nisso' | 'hindsight'

export interface MemViewInfo {
  kind: MemViewKind | null
  /** The type keys in display order (tiers or fact types). */
  types: string[]
  /** The source has a daily log (Nisso memory). */
  dailyLog: boolean
}

export interface MemBank {
  id: string
  name: string
  factCount: number
  lastWriteAt: string | null
}

export interface MemStats {
  memories: number
  links: number
  documents: number
  byType: Record<string, number>
  lastWriteAt: string | null
  pending: number
}

export interface MemBucket {
  time: string
  counts: Record<string, number>
}

export interface MemGraphNode {
  id: string
  label: string
  mentions: number
}
export interface MemGraphEdge {
  source: string
  target: string
  weight: number
}
export interface MemGraph {
  nodes: MemGraphNode[]
  edges: MemGraphEdge[]
  totalEntities: number
}

export interface MemEntity {
  id: string
  name: string
  mentions: number
  firstSeen: string | null
  lastSeen: string | null
}

export interface MemItem {
  id: string
  text: string
  /** Hindsight appends " | When: … | Involving: …" to a fact; split off for display. */
  when: string | null
  involving: string | null
  type: string
  date: string | null
  entities: string[]
  /** Nisso memory: the share (`share-<id>`) whose guest taught it, null for the owner's side. */
  author?: string | null
}

export interface MemPage {
  items: MemItem[]
  total: number
}

export interface MemDailyLogEntry {
  /** HH:MM in the install's time zone. */
  time: string
  content: string
  kind: 'entry' | 'digest'
}
export interface MemDailyLog {
  date: string
  entries: MemDailyLogEntry[]
}

export interface MemItemsQuery {
  type?: string
  q?: string
  entityId?: string
  limit?: number
  offset?: number
}
