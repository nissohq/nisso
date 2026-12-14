/** Engine unions shared by main and the renderer (one source; main/engine/types.ts re-exports them). */
export type EngineMode = 'external' | 'builtin'
export type EngineStatus = 'starting' | 'running' | 'degraded' | 'stopped' | 'missing'

export const isEngineMode = (v: unknown): v is EngineMode => v === 'external' || v === 'builtin'

/** The engine is up and usable: running, or the deliberate gateway isolation gate (serve runs, the gateway is held back
 * until the pack's HERMES_HOME isolation is proven: degraded/engine.gatewayUnverified, which can last for good). */
export function isHealthy(status: EngineStatus, detail: string | null): boolean {
  return status === 'running' || (status === 'degraded' && detail === 'engine.gatewayUnverified')
}

/** The built-in engine's long-term memory: the light SQLite provider (default), Hindsight (opt-in pack) or none. */
export type MemoryBackend = 'nisso' | 'hindsight' | 'none'
export const MEMORY_BACKENDS: readonly MemoryBackend[] = ['nisso', 'hindsight', 'none']
export const isMemoryBackend = (v: unknown): v is MemoryBackend => v === 'nisso' || v === 'hindsight' || v === 'none'

/** A downloadable engine pack: the core (the engine), Hindsight (memory) or the local embedder (memory-local). */
export type EnginePackKind = 'core' | 'memory' | 'memory-local'

/** Pack install progress, shown by the renderer. */
export interface Progress {
  kind: EnginePackKind
  phase: 'download' | 'verify' | 'extract' | 'selftest' | 'done'
  received: number
  total: number
}

export interface EngineVersion {
  engine: string
  hindsight: string | null
}

/** What the renderer (and the phone, read-only) knows about the engine. */
export interface EngineInfo {
  mode: EngineMode
  status: EngineStatus
  /** An `errors.<code>` code explaining the status, or null. */
  detail: string | null
  /** Params of the detail code (e.g. `{ name }` for `engine.childDegraded`). */
  detailParams: Record<string, string>
  version: EngineVersion | null
  /** prefs.engine.memory: the built-in engine's memory backend (external mode ignores it). */
  memoryBackend: MemoryBackend
  /** Built-in: the pinned core pack id whose upgrade was rolled back (retried only by hand), or null. */
  upgradeFailed: string | null
  /** `size` (here and on memoryLocalPack): the pinned pack's download size in bytes from the lock; null or missing
   * hides the number (review minor: no hard-coded sizes in the copy). */
  corePack: { pinned: string | null; installed: string | null; size?: number | null }
  /** `size`: the pinned Hindsight pack's download size in bytes from the lock (null hides the number). */
  memoryPack: { pinned: string | null; installed: string | null; size: number | null }
  /** The local embedder pack (onnxruntime + e5-small) for nisso memory without an embeddings API. */
  memoryLocalPack: { pinned: string | null; installed: string | null; size?: number | null }
  /** Nisso memory's embedder: its identity (null = FTS only) and the rows still waiting for a vector; null when the
   * backend is not nisso or nothing is known yet. */
  embedder: { identity: string | null; pending: number } | null
  /** Built-in: the engine's own Hindsight data or pack is on disk (offers "Delete Hindsight data" outside Hindsight mode). */
  hindsightData: boolean
  /** Built-in nisso: the local embedder pack (semantic search) is offered for an on-request download; never automatic. */
  localEmbedderOffered: boolean
  /** `error`: the LocalizedError code of the last failed install, cleared by the next attempt. */
  install: { running: boolean; error: string | null }
}
