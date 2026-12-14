import { FACT_TYPES } from '../../shared/hindsight'
import type { MemoryBackend } from '../../shared/engine'
import type { MemViewInfo } from '../../shared/memory-view'
import { HindsightClient } from '../hindsight/client'
import type { Engine } from '../engine/types'
import { nissoViewSource, type MemoryViewSource } from './nisso-view'

export type { MemoryViewSource }

/** Today's Hindsight view behind the neutral interface: the same HindsightClient, unchanged in behaviour. */
export function hindsightViewSource(hs: HindsightClient = new HindsightClient()): MemoryViewSource {
  return {
    kind: 'hindsight',
    types: FACT_TYPES,
    dailyLogs: false,
    banks: (profile = 'default') => hs.banks(profile),
    stats: (bank) => hs.stats(bank),
    timeseries: (bank, period) => hs.timeseries(bank, period),
    graph: (bank, limit, minCount) => hs.entityGraph(bank, limit, minCount),
    entity: (bank, id) => hs.entity(bank, id),
    items: (bank, o) => hs.memories(bank, o),
    dailyLog: async () => ({ dates: [], log: null })
  }
}

/** Which view the app shows (spec §3.8): the external engine always gets Hindsight (the user's own, read through
 * `readHindsightConfig(profile, home)` as today); the built-in engine gets the backend it runs: Nisso memory,
 * Hindsight, or nothing for `none`. */
export function memoryViewSource(
  engine: Pick<Engine, 'mode' | 'profileDir'>,
  prefs: { get(): { engine: { memory: MemoryBackend } } },
  o: { hs?: HindsightClient } = {}
): MemoryViewSource | null {
  if (engine.mode === 'external') return hindsightViewSource(o.hs)
  const backend = prefs.get().engine.memory
  if (backend === 'nisso') return nissoViewSource({ profileDir: (p) => engine.profileDir(p) })
  if (backend === 'hindsight') return hindsightViewSource(o.hs)
  return null
}

export function viewInfo(src: MemoryViewSource | null): MemViewInfo {
  return src ? { kind: src.kind, types: [...src.types], dailyLog: src.dailyLogs } : { kind: null, types: [], dailyLog: false }
}
