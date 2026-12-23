import { join } from 'node:path'
import type { CoreServices } from '../core/services'
import { clearRetiredHomebaseItems } from '../core/homebase/items'
import { machineId } from '../core/homebase/machine-id'
import { readHomeState } from '../core/homebase/state'
import { createHub, type Hub } from '../core/sync/hub'
import { openHubStore } from '../core/sync/hub-store'
import { selectionSync } from '../core/sync/machine'
import { hubKey, hubMacId, hubPaired } from '../core/sync/pair'
import { openDocStore, wireDoc } from '../core/sync/doc-store'
import { openMemStore } from '../core/sync/memory-store'
import { projectSync } from '../core/sync/project-sync'
import { engineMemorySync } from '../core/sync/memory-wiring'
import { conflictViews, cronItems, engineConfigSync, mcpPlaceViews, settleConflict } from '../core/sync/config-wiring'
import { setBotRenamedListener, setCronHook } from '../core/sync/guard'
import { cronSync, httpCronApi, type Selection } from '../core/sync/cron-sync'
import { onlineTracker } from '../core/sync/cron-missed'
import { dropHeldRunTime } from '../core/sync/cron-back-hold'
import { cronFlock } from './flock'
import { SYNC_DIR } from '../core/sync/hub-store'
import type { SecretBox } from '../core/host'
import { serverHost } from './host'
import { corePackId, syncVersion } from '../core/sync/version'
import { builtinLayout } from '../main/engine/paths'
import type { Engine } from '../main/engine/types'
import { kanbanSwitch, ownerSetting, questionsSwitch } from '../main/prefs'
import { listProfiles } from '../main/vault/service'
import { APP_VERSION } from '../shared/app-version'
import { homeMode } from '../shared/homebase'
import type { SkewReason } from '../shared/sync'
import { hubGatewayControl, setGatewayControl } from '../core/sync/control'
import { appsTree, localApps } from '../core/sync/app-side'
import { liveQueue } from '../core/sync/live'
import { localTree } from '../core/sync/tree'
import type { AppsService } from '../main/apps/service'
import { currentDocumentRoots } from '../main/prefs'
import { moveToTrash } from './trash'
import { oneAtATime } from '../core/sync/one-at-a-time'

/** How often the VPS runs its own sync passes (it is the hub: no network in between). */
const PASS_MS = 15_000

/**
 * The selection as the VPS's cron gate reads it, for jobs that have no home yet. While the Mac's last request was
 * skewed (or it has not talked to this hub since the VPS was updated: unknown) the Mac pauses its own gate and keeps
 * running what it ran, so a switch here must not give those jobs a home, resume or pause them (`frozen`).
 */
export function vpsSelection(sel: { machine: string | null; epoch: number | null }, self: string, macSkew: SkewReason | undefined): Selection {
  return { self: sel.machine === self, epoch: sel.epoch, ...(macSkew !== null ? { frozen: true } : {}) }
}

export interface HubSide {
  hub: Hub
  /** The sync loop; after the engine started. */
  start(): void
  stop(): void
}

/**
 * The VPS's part of "Nisso on two machines" (spec 2026-12-12): only in shared mode with a paired Mac. The hub routes
 * go on the bridge; the VPS's own machine runs the same sync as the Mac, in process. Its engine gateway runs whatever
 * is selected (spec 2026-12-18): nothing here starts, stops or gates it.
 */
/** The VPS's bots that need their app MCP entry (re)written: told of each one that came or got a new name, flushed after each pass. */
export interface HubBots {
  changed(bot: string): void
  flush(): Promise<void>
}

export function hubSide(o: { dataDir: string; core: CoreServices; engine: Engine; packDir?: string; box?: SecretBox; bots?: HubBots; apps?: AppsService }): HubSide | null {
  if (homeMode(readHomeState(join(o.dataDir, 'homebase'))) !== 'shared' || !hubPaired(o.dataDir)) return null
  const self = machineId(o.dataDir)
  const store = openHubStore(o.dataDir)
  const version = () => syncVersion({ app: APP_VERSION, core: corePackId(builtinLayout(o.dataDir), o.packDir) })
  const docs = openDocStore(o.dataDir)
  const mem = openMemStore(o.dataDir)
  // The owner's documents and published apps (spec 2026-12-23): the Mac reads and writes them here.
  const filesDir = join(o.dataDir, 'sync-files')
  const trees = {
    docs: localTree({ machine: self, root: () => currentDocumentRoots()[0]?.path ?? null, cacheFile: join(filesDir, 'docs-cache.json'), trash: (p) => moveToTrash(p) }),
    ...(o.apps ? { apps: appsTree({ machine: self, dir: join(o.dataDir, 'published-apps'), cacheFile: join(filesDir, 'apps-cache.json') }) } : {})
  }
  // A page here whose service runs on the Mac: the Mac keeps asking for these requests, since it cannot be reached from here.
  const queue = liveQueue()
  const hub = createHub({ ...(o.apps ? { live: { queue, serve: (a) => o.apps!.serveLive(a) } } : {}), trees, apps: o.apps && localApps({ apps: o.apps, projects: o.core.projectStore }), dataDir: o.dataDir, self, store, version, peer: () => hubMacId(o.dataDir), waiting: () => o.core.inbox.items().length, docs, mem })
  // Phase 2 (§5, §6): this machine's own config sync, against the hub in process.
  const key = hubKey(o.dataDir, o.box ?? serverHost(o.dataDir).secretBox)
  const kindOf = (id: string): 'mac' | 'vps' | null => (id === self ? 'vps' : id === hubMacId(o.dataDir) ? 'mac' : null)
  const syncDir = join(o.dataDir, SYNC_DIR)
  const profiles = () => listProfiles(join(o.engine.home(), 'profiles'))
  // A server does not sleep: online since its start (one grace before a new item), only a restart resets it.
  const vpsOnline = onlineTracker(Date.now(), true)
  const cron = key
    ? cronSync({
        syncDir,
        self,
        selfName: 'vps',
        home: () => o.engine.home(),
        api: httpCronApi(o.core.http),
        // B7: the run time of a job held at the start goes under the engine's own lock (util-linux flock).
        dropRunTime: (profile, id) => dropHeldRunTime({ home: o.engine.home(), profile, id, lock: cronFlock }),
        events: cronItems(o.core.inbox, 'VPS'),
        // Each job runs on its home (spec 2026-12-18). For a job without one yet: no selection means the Mac runs it,
        // as before the VPS was added; while the Mac is on another version the selection decides nothing.
        selected: () => {
          const mac = hubMacId(o.dataDir)
          return vpsSelection(loop.selection(), self, mac ? store.lastSkew(mac) : undefined)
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
        cron,
        // A missed run of the Mac's jobs (spec 2026-12-18 decision 3): the Mac is seen when it talks to the hub.
        homeSeenAt: () => {
          const mac = hubMacId(o.dataDir)
          return mac ? store.lastSeen(mac) : null
        },
        // The hub is in process, so "reached" says nothing of the Mac; the Mac's last-seen time decides.
        watch: () => ({ reached: false, onlineSince: vpsOnline.since() }),
        projects: cron && projectSync({ store: o.core.projectStore, cron, questions: questionsSwitch(o.core.prefs), kanban: kanbanSwitch(o.core.prefs), owner: ownerSetting(o.core.prefs) }),
        // An import runs on the Mac only.
        between: (fn) => fn(),
        // A removed bot's home (with its entry) went to the sync trash: nothing to do for it.
        bots: o.bots ? { created: (bot) => o.bots?.changed(bot), renamed: (_from, to) => o.bots?.changed(to), deleted: () => undefined } : null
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
  const loop = selectionSync({ dataDir: o.dataDir, self, hub: hub.forCaller(self) })
  let timer: ReturnType<typeof setInterval> | null = null
  // One at a time (the cron gate cannot run twice at once): a move's pass and the timer's share one.
  const syncPass = async (): Promise<void> => {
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
  // The app MCP entries after the pass that wrote the bots' files, so the two never write one config.yaml at once.
  const pass = oneAtATime(async (): Promise<void> => {
    try {
      await syncPass()
    } finally {
      await o.bots?.flush().catch(() => undefined)
    }
  })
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
    start() {
      o.apps?.setOther(queue.ask)
      setGatewayControl(control)
      clearRetiredHomebaseItems(o.core.inbox)
      if (config)
        setBotRenamedListener((from, to) => {
          config.renamed(from, to)
          o.bots?.changed(to)
        })
      if (cron)
        setCronHook({
          elsewhere: (profile, id) => {
            const e = cron.elsewhere(profile, id)
            return e ? { on: cron.homeOf(profile, id) ?? 'mac', paused: e.paused } : null
          },
          homeOf: (profile, id) => cron.homeOf(profile, id),
          moving: (profile, id) => cron.moving(profile, id),
          ownerPause: (profile, id, paused) => cron.ownerPause(profile, id, paused),
          move: async (profile, id, to) => {
            await cron.move(profile, id, to)
            void pass().catch(() => undefined)
          },
          runHere: (profile, uid) => cron.runHere(profile, uid),
          moveHere: async (profile, uid) => {
            await cron.move(profile, uid, 'vps')
            void pass().catch(() => undefined)
          }
        })
      config?.sweep()
      void pass()
      timer = setInterval(() => void pass(), PASS_MS)
      timer.unref?.()
    },
    stop() {
      o.apps?.setOther(null)
      queue.stop()
      setGatewayControl(null)
      setBotRenamedListener(null)
      setCronHook(null)
      if (timer) clearInterval(timer)
      store.close()
      docs.close()
      mem.close()
    }
  }
}
