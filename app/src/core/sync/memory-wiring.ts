import { join } from 'node:path'
import type { InboxStore } from '../../main/inbox/store'
import { coreRunCli, type RunCli } from '../../main/memory/sink'
import type { BuiltinLayout } from '../../main/engine/paths'
import { clearHomebaseItem, raiseHomebaseItem } from '../homebase/items'
import { diskMemoryBackend } from '../move/nisso'
import { memorySync, type MemoryHub, type MemorySync } from './memory-sync'

/** The plugin's CLI for the sync: a batch of rows (with their vectors) can take a while to apply. */
const MEMORY_CLI_MS = 120_000

/**
 * One machine's shared memory (spec 2026-12-12 §7) with its engine and its inbox: the core pack's nisso_memory CLI,
 * the memory backend as prefs.json says it now (§7.5), and the "different memory" item.
 */
export function engineMemorySync(o: {
  syncDir: string
  self: string
  isVps: boolean
  hub: MemoryHub
  home: () => string
  profiles: () => string[]
  layout: BuiltinLayout
  /** The VPS runs its engine pack from a fixed dir. */
  packDir?: string
  dataDir: string
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>
  run?: RunCli
}): MemorySync {
  return memorySync({
    syncDir: o.syncDir,
    self: o.self,
    isVps: o.isVps,
    hub: o.hub,
    local: {
      home: o.home,
      profiles: o.profiles,
      run: o.run ?? coreRunCli(o.layout, MEMORY_CLI_MS, o.packDir ? { packDir: o.packDir } : {}),
      backend: diskMemoryBackend(join(o.dataDir, 'prefs.json'), () => 'nisso')
    },
    events: {
      differs: (on) => (on ? void raiseHomebaseItem(o.inbox, 'memoryDiffers') : clearHomebaseItem(o.inbox, 'memoryDiffers'))
    }
  })
}
