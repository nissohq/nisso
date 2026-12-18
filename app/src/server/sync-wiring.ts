import { join } from 'node:path'
import type { CoreServices } from '../core/services'
import { raiseHomebaseItem } from '../core/homebase/items'
import { machineId } from '../core/homebase/machine-id'
import { readHomeState } from '../core/homebase/state'
import { conflictPolicy, watchGatewayLog } from '../core/sync/conflict-watch'
import { gateConfigs } from '../core/sync/gateway'
import { createHub, type Hub } from '../core/sync/hub'
import { openHubStore } from '../core/sync/hub-store'
import { gatewaySync, engineLocalGateway } from '../core/sync/machine'
import { hubKey, hubMacId, hubPaired } from '../core/sync/pair'
import { openDocStore, wireDoc } from '../core/sync/doc-store'
import { openMemStore } from '../core/sync/memory-store'
import { projectSync } from '../core/sync/project-sync'
import { engineMemorySync } from '../core/sync/memory-wiring'
import { conflictViews, cronItems, engineConfigSync, mcpPlaceViews, settleConflict } from '../core/sync/config-wiring'
import { setBotRenamedListener, setCronHook } from '../core/sync/guard'
import { cronSync, httpCronApi } from '../core/sync/cron-sync'
import { SYNC_DIR } from '../core/sync/hub-store'
import type { SecretBox } from '../core/host'
import { serverHost } from './host'
import { corePackId, syncVersion } from '../core/sync/version'
import { nissoProfileHome } from '../core/move/nisso'
import { builtinLayout } from '../main/engine/paths'
import type { Engine } from '../main/engine/types'
import { kanbanSwitch, questionsSwitch } from '../main/prefs'
import { listProfiles } from '../main/vault/service'
import { APP_VERSION } from '../shared/app-version'
import { homeMode } from '../shared/homebase'
import { hubGatewayControl, setGatewayControl } from '../core/sync/control'

/** How often the VPS reconciles its own platforms against its table (it is the hub: no network in between). */
const PASS_MS = 15_000

export interface HubSide {
  hub: Hub
  /** The start gate (§8), before the engine starts: every platform the Mac owns is switched off in the configs. */
  gate(): void
  /** The reconcile loop and the gateway log watch; after the engine started. */
  start(): void
  stop(): void
}

/**
 * The VPS's part of "Nisso on two machines" (spec 2026-12-12): only in shared mode with a paired Mac. The hub routes
 * go on the bridge; the VPS's own machine runs the same gateway loop as the Mac, in process.
 */
export function hubSide(o: { dataDir: string; core: CoreServices; engine: Engine; packDir?: string; box?: SecretBox }): HubSide | null {
  if (homeMode(readHomeState(join(o.dataDir, 'homebase'))) !== 'shared' || !hubPaired(o.dataDir)) return null
  const self = machineId(o.dataDir)
  const store = openHubStore(o.dataDir)
  const local = engineLocalGateway({ http: o.core.http, home: () => o.engine.home(), profiles: () => listProfiles(join(o.engine.home(), 'profiles')) })
  const version = () => syncVersion({ app: APP_VERSION, core: corePackId(builtinLayout(o.dataDir), o.packDir) })
  const docs = openDocStore(o.dataDir)
  const mem = openMemStore(o.dataDir)
  const hub = createHub({ dataDir: o.dataDir, self, store, local, version, peer: () => hubMacId(o.dataDir), waiting: () => o.core.inbox.items().length, docs, mem })
  // Phase 2 (§5, §6): this machine's own config sync, against the hub in process.
  const key = hubKey(o.dataDir, o.box ?? serverHost(o.dataDir).secretBox)
  const kindOf = (id: string): 'mac' | 'vps' | null => (id === self ? 'vps' : id === hubMacId(o.dataDir) ? 'mac' : null)
  const syncDir = join(o.dataDir, SYNC_DIR)
  const profiles = () => listProfiles(join(o.engine.home(), 'profiles'))
  const cron = key
    ? cronSync({
        syncDir,
        self,
        home: () => o.engine.home(),
        api: httpCronApi(o.core.http),
        events: cronItems(o.core.inbox, 'VPS'),
        // No selection yet: the Mac runs the jobs, as before the VPS was added.
        selected: () => {
          const s = loop.selection()
          return { self: s.machine === self, epoch: s.epoch, forced: s.forced }
        }
      })
    : undefined
  const config = key
    ? engineConfigSync({
        syncDir,
        self,
        isVps: true,
        key,
        hub: { push: async (at, files, ops) => docs.push(self, at, files, ops), changes: async (since) => docs.changes(since), doc: async (path) => wireDoc(docs.doc(path)), mcpPlaces: async () => docs.mcpPlaces(), now: Date.now },
        engine: o.engine,
        profiles,
        inbox: o.core.inbox,
        kindOf,
        owners: () => loop.state().owners,
        cron,
        projects: cron && projectSync({ store: o.core.projectStore, cron, questions: questionsSwitch(o.core.prefs), kanban: kanbanSwitch(o.core.prefs) }),
        // An import runs on the Mac only.
        between: (fn) => fn(),
        bots: null
      })
    : null
  // Phase 4 (§7): this machine's own memory sync, against the hub in process (its copy is the reference).
  const memory = engineMemorySync({
    syncDir,
    self,
    isVps: true,
    hub: {
      memChanges: async (since, backend) => {
        mem.setBackend(self, backend)
        return mem.changes(since)
      },
      memPush: async (bot, items, backend) => {
        mem.setBackend(self, backend)
        return mem.push(self, bot, items)
      },
      memFile: async (bot, name, text, baseRev) => mem.pushFile(self, bot, name, text, baseRev),
      now: Date.now
    },
    home: () => o.engine.home(),
    profiles,
    layout: builtinLayout(o.dataDir),
    packDir: o.packDir,
    dataDir: o.dataDir,
    inbox: o.core.inbox
  })
  let configOk = false
  const loop = gatewaySync({ dataDir: o.dataDir, self, hub: hub.forCaller(self), local })
  let timer: ReturnType<typeof setInterval> | null = null
  let watch: { stop(): void } | null = null
  const pass = async (): Promise<void> => {
    await loop.pass().catch(() => undefined)
    if (!config) return
    try {
      configOk = !(await config.pass()).queued
    } catch (e) {
      configOk = false
      console.warn(`[sync] config pass failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    await config.gate()
    try {
      await memory.pass()
    } catch (e) {
      console.warn(`[sync] memory pass failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const gw = hubGatewayControl({ self, macId: () => hubMacId(o.dataDir), store, hub: hub.forCaller(self) })
  const control: typeof gw = {
    ...gw,
    status: () => ({ ...gw.status(), configSync: configOk, memorySync: memory.status() }),
    conflicts: async () => conflictViews(docs.conflictsSince(0), syncDir, kindOf, (id) => o.core.projectStore.get(id)?.name ?? null),
    async settleConflict(id, restore) {
      await settleConflict({ syncDir, rows: docs.conflictsSince(0), id, restore, doRestore: async (path, rev) => docs.restore(path, rev, self, Date.now()) })
      if (restore) await pass()
    },
    mcpPlaces: async (profile) => mcpPlaceViews({ home: o.engine.home(), profile, places: docs.mcpPlaces(), macId: hubMacId(o.dataDir) }),
    async setMcpPlace(profile, server, macOnly) {
      const mac = hubMacId(o.dataDir)
      docs.setMcpPlace(profile, server, macOnly && mac ? mac : 'everywhere')
      await pass()
    }
  }
  return {
    hub,
    gate() {
      const home = o.engine.home()
      const homes = listProfiles(join(home, 'profiles')).map((profile) => ({ profile, home: nissoProfileHome(home, profile) }))
      const stopped = gateConfigs(homes, store.owners(), self)
      if (stopped.length) console.info(`[sync] start gate: ${stopped.length} platform(s) owned by the Mac switched off here`)
    },
    start() {
      setGatewayControl(control)
      if (config) setBotRenamedListener((from, to) => config.renamed(from, to))
      if (cron)
        setCronHook({
          elsewhere: (profile, id) => {
            const e = cron.elsewhere(profile, id)
            return e ? { on: 'mac', paused: e.paused } : null
          },
          ownerPause: (profile, id, paused) => cron.ownerPause(profile, id, paused)
        })
      config?.sweep()
      void pass()
      timer = setInterval(() => void pass(), PASS_MS)
      timer.unref?.()
      watch = watchGatewayLog({
        home: o.engine.home(),
        onConflict: conflictPolicy({
          ownsPlatform: (p) => store.owners().some((r) => r.platform === p && r.owner === self),
          pass,
          tellOwner: () => void raiseHomebaseItem(o.core.inbox, 'gatewayOther')
        })
      })
    },
    stop() {
      setGatewayControl(null)
      setBotRenamedListener(null)
      setCronHook(null)
      if (timer) clearInterval(timer)
      watch?.stop()
      store.close()
      docs.close()
      mem.close()
    }
  }
}
