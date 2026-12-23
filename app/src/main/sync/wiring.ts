import { join } from 'node:path'
import type { SecretBox } from '../../core/host'
import { clearHomebaseItem, clearRetiredHomebaseItems, raiseHomebaseItem } from '../../core/homebase/items'
import { machineId } from '../../core/homebase/machine-id'
import { readHomeState } from '../../core/homebase/state'
import { hubClient, type HubClient } from '../../core/sync/client'
import { setBotRenamedListener, setCronHook } from '../../core/sync/guard'
import { cronSync, httpCronApi } from '../../core/sync/cron-sync'
import { onlineTracker } from '../../core/sync/cron-missed'
import { projectSync, type SyncedOwner } from '../../core/sync/project-sync'
import { engineMemorySync } from '../../core/sync/memory-wiring'
import { conflictViews, cronItems, engineConfigSync, mcpPlaceViews, settleConflict } from '../../core/sync/config-wiring'
import { SYNC_DIR } from '../../core/sync/hub-store'
import { selectionSync, type SelectionSync } from '../../core/sync/machine'
import { readClientPair } from '../../core/sync/pair'
import { certNotAfter } from '../../core/auth/ping'
import { vpsNet } from './vps-net'
import { corePackId, syncVersion } from '../../core/sync/version'
import { APP_VERSION } from '../../shared/app-version'
import { sharesBots } from '../../shared/homebase'
import { NOT_PAIRED, type SwitchResult, type SyncStatus } from '../../shared/sync'
import { setGatewayControl, type GatewayControl } from '../../core/sync/control'
import { sharedFiles } from '../../core/sync/shared-files'
import { appsTree, localApps } from '../../core/sync/app-side'
import { liveWorker } from '../../core/sync/live'
import { localTree } from '../../core/sync/tree'
import type { AppsService } from '../apps/service'
import { oneAtATime } from '../../core/sync/one-at-a-time'
import type { InboxStore } from '../inbox/store'
import { builtinLayout } from '../engine/paths'
import type { Engine } from '../engine/types'
import type { EngineHttp } from '../engine-api/http'
import type { Prefs, SyncedSwitch } from '../prefs'
import type { Importer } from '../importer/wiring'
import type { ProjectStore } from '../projects/store'
import { listProfiles } from '../vault/service'

/** How often the Mac asks the hub: often while it does not answer (or the versions differ), less while it does. */
export const PASS_DOWN_MS = 15_000
export const PASS_UP_MS = 30_000
/** §12: a skew above 2 min is logged, above 10 min the owner is told. */
const CLOCK_LOG_MS = 2 * 60_000
const CLOCK_TELL_MS = 10 * 60_000

/** Spec https pairing §7.6: the certificate look, every 6 h; under 48 h left is a inbox item. */
const CERT_LOOK_MS = 6 * 3600_000
const CERT_WARN_MS = 48 * 3600_000

/** What the Mac gives of its own to both machines: its documents folder and its published apps. */
export interface MacFiles {
  root(): string | null
  trash(path: string): Promise<void>
  apps: AppsService
}

export interface MacSync extends GatewayControl {
  start(): void
  stop(): void
  status(): SyncStatus
  switchTo(to: 'mac' | 'vps'): Promise<SwitchResult>
  /** One pass now (after the VPS was updated, or the switcher saw it come back). */
  poke(): Promise<void>
}


/**
 * The Mac's part of "Nisso on two machines" (spec 2026-12-12): the version check (§12) and the selected machine against
 * the hub on the VPS, then the config, cron and memory sync. The Mac's engine gateway runs whatever is selected (spec
 * 2026-12-18): nothing here starts or stops it. Null unless home.json is in shared mode and the pairing can be opened.
 */
export function macSync(o: { userData: string; box: SecretBox; http: EngineHttp; engine: Engine; inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>; projects: ProjectStore; importer: Pick<Importer, 'run' | 'map'> | null; prefs: Pick<Prefs, 'botRenamed' | 'botDeleted'>; questions: SyncedSwitch; kanban: SyncedSwitch; owner?: SyncedOwner; files?: MacFiles; fetch?: typeof fetch; certNotAfter?: (origin: string) => Promise<number | null>; isOnline?: () => boolean; power?: PowerEvents }): MacSync | null {
  const st = readHomeState(join(o.userData, 'homebase'))
  if (!sharesBots(st)) return null
  const pair = readClientPair(o.userData, o.box)
  if (!pair || !st) return null
  const self = machineId(o.userData)
  const vps = st.peers.find((p) => p.id === pair.hubId)
  const net = vpsNet(pair, vps ?? null, o.fetch)
  const client: HubClient = hubClient({
    pair,
    self,
    version: () => syncVersion({ app: APP_VERSION, core: corePackId(builtinLayout(o.userData)) }),
    fetch: net.fetch,
    auth: net.auth
  })
  const profiles = () => listProfiles(join(o.engine.home(), 'profiles'))
  const loop: SelectionSync = selectionSync({ dataDir: o.userData, self, hub: client })
  const kindOf = (id: string): 'mac' | 'vps' | null => (id === self ? 'mac' : id === pair.hubId ? 'vps' : null)
  const syncDir = join(o.userData, SYNC_DIR)
  // Phase 2 (§5, §6): the bots' files and secrets, both ways.
  // Phase 3: one job list; each job runs on its home (spec 2026-12-18). The selection (none yet: this Mac, as before the
  // VPS) only decides for jobs that have no home yet.
  const cron = cronSync({
    syncDir,
    self,
    selfName: 'mac',
    home: () => o.engine.home(),
    api: httpCronApi(o.http),
    events: cronItems(o.inbox, 'Mac'),
    selected: () => {
      const s = loop.selection()
      // A VPS on the old protocol (this Mac updated first) runs every job by the selection: so does this Mac until then.
      return { self: (s.machine ?? self) === self, epoch: s.epoch, ...(loop.hubOlder() ? { older: true } : {}) }
    }
  })
  // Not while an import fills the bots: the two would write the same files, and half a bot would travel.
  let importing = false
  const between = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    if (!o.importer) return fn()
    let ran = false
    try {
      return await o.importer.run.betweenRuns(() => ((ran = true), fn()))
    } finally {
      importing = !ran
    }
  }
  const bots = {
    renamed: (from: string, to: string) => {
      o.prefs.botRenamed(from, to)
      o.importer?.map.rename(from, to)
    },
    deleted: (bot: string) => {
      o.prefs.botDeleted(bot)
      o.importer?.map.remove(bot)
    }
  }
  // A missed run of the VPS's jobs (spec 2026-12-18 decision 3): the VPS is seen when the hub answers. Not reached, the
  // Mac tells it only while it is online itself (the local network state: nothing outside is asked), and one grace after
  // it woke or came online; both followed apart from the passes.
  let online: MacOnline | null = null
  const watch = () => ({ reached: loop.state().reachable, onlineSince: online?.since() ?? null })
  const config = engineConfigSync({ between, bots, syncDir, self, isVps: false, key: Buffer.from(pair.key, 'base64'), hub: client, engine: o.engine, profiles, inbox: o.inbox, kindOf, cron, homeSeenAt: () => client.lastContact(), watch, projects: projectSync({ store: o.projects, cron, questions: o.questions, kanban: o.kanban, owner: o.owner }) })
  setBotRenamedListener((from, to) => config.renamed(from, to))
  // Phase 4 (§7): the bots' memory, both ways; the VPS's copy is the reference.
  const memory = engineMemorySync({ syncDir, self, isVps: false, hub: client, home: () => o.engine.home(), profiles, layout: builtinLayout(o.userData), dataDir: o.userData, inbox: o.inbox })
  setCronHook({
    elsewhere: (profile, id) => {
      const e = cron.elsewhere(profile, id)
      return e ? { on: cron.homeOf(profile, id) ?? 'vps', paused: e.paused } : null
    },
    homeOf: (profile, id) => cron.homeOf(profile, id),
    moving: (profile, id) => cron.moving(profile, id),
    ownerPause: (profile, id, paused) => cron.ownerPause(profile, id, paused),
    // The move is noted at once; a pass now pauses or holds the job here and sends it (not awaited: the VPS may be away).
    move: async (profile, id, to) => {
      await cron.move(profile, id, to)
      void pass().catch(() => undefined)
    },
    runHere: (profile, uid) => cron.runHere(profile, uid),
    moveHere: async (profile, uid) => {
      await cron.move(profile, uid, 'mac')
      void pass().catch(() => undefined)
    }
  })
  const filesDir = join(o.userData, 'sync-files')
  const files = o.files
    ? sharedFiles({
        dir: filesDir,
        self,
        hubId: pair.hubId,
        client,
        docs: localTree({ machine: self, root: o.files.root, cacheFile: join(filesDir, 'docs-cache.json'), trash: o.files.trash }),
        apps: { side: localApps({ apps: o.files.apps, projects: o.projects }), tree: appsTree({ machine: self, dir: join(o.userData, 'published-apps'), cacheFile: join(filesDir, 'apps-cache.json') }) },
        inbox: o.inbox,
        ready: () => !stopped && !importing && loop.state().reachable && !loop.state().skew
      })
    : null
  const live = files ? liveWorker({ hub: client.live, serve: (a) => o.files!.apps.serveLive(a) }) : null
  let configOk = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const afterPass = (): void => {
    // Spec https pairing §8.3: the VPS refused this Mac's key.
    if (client.revoked?.()) raiseHomebaseItem(o.inbox, 'macRevoked')
    else if (loop.state().reachable) clearHomebaseItem(o.inbox, 'macRevoked')
    const s = loop.state()
    if (s.skew) raiseHomebaseItem(o.inbox, 'syncSkew')
    else if (s.reachable) clearHomebaseItem(o.inbox, 'syncSkew')
    const off = client.clockOffset()
    if (off !== null && s.reachable) {
      if (Math.abs(off) > CLOCK_LOG_MS) console.warn(`[sync] this Mac's clock is ${Math.round(off / 1000)} s off the VPS's`)
      if (Math.abs(off) > CLOCK_TELL_MS) raiseHomebaseItem(o.inbox, 'clockSkew')
      else clearHomebaseItem(o.inbox, 'clockSkew')
    }
  }
  // Spec https pairing §7.6: the VPS's 6-day certificate, looked at from here too (the VPS's own check cannot reach the
  // owner once it expired). A pinned self-signed one does not renew.
  let certAt = 0
  const checkCert = async (): Promise<void> => {
    if (vps?.transport !== 'https' || pair.pin || Date.now() - certAt < CERT_LOOK_MS) return
    certAt = Date.now()
    const until = await (o.certNotAfter ?? certNotAfter)(new URL(pair.hubUrl).origin)
    if (until === null) return
    if (until - Date.now() < CERT_WARN_MS) raiseHomebaseItem(o.inbox, 'certFailing')
    else clearHomebaseItem(o.inbox, 'certFailing')
  }
  // One at a time (the cron gate cannot run twice at once): a move's pass and the timer's share one.
  const pass = oneAtATime(async (): Promise<void> => {
    await loop.pass()
    afterPass()
    void checkCert().catch(() => undefined)
    const s = loop.state()
    // Skewed versions pause the config sync too (the hub answers 409); unreachable queues in the outbox.
    if (!s.skew) {
      try {
        configOk = !(await config.pass()).queued
      } catch (e) {
        configOk = false
        console.warn(`[sync] config pass failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      await config.gate()
      try {
        await between(memory.pass)
      } catch (e) {
        console.warn(`[sync] memory pass failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    } else if (loop.hubOlder()) {
      // The Mac updated first, the VPS not yet: nothing travels, but the jobs here follow the old rule (the selection of
      // the last contact), as the old VPS does; nothing is sent.
      await config.gate({ push: false })
    }
  })
  const schedule = (): void => {
    if (stopped) return
    const s = loop.state()
    timer = setTimeout(() => void pass().finally(schedule), s.reachable && !s.skew ? PASS_UP_MS : PASS_DOWN_MS)
    timer.unref?.()
  }

  return {
    start() {
      online = macOnline({ isOnline: o.isOnline ?? (() => true), power: o.power })
      clearRetiredHomebaseItems(o.inbox)
      config.sweep()
      o.files?.apps.setOther(client.live.ask)
      live?.start()
      void pass().finally(() => (schedule(), files?.start()))
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      online?.stop()
      files?.stop()
      live?.stop()
      o.files?.apps.setOther(null)
      setBotRenamedListener(null)
      setCronHook(null)
    },
    status: () => {
      const s = loop.state()
      return { paired: true, here: 'mac', reachable: s.reachable, skew: s.skew, lastContact: client.lastContact(), clockOffset: client.clockOffset(), configSync: configOk, importing, memorySync: memory.status(), otherWaiting: client.waiting(), active: kindOf(loop.active() ?? '') }
    },
    // Only what the switcher shows (spec 2026-12-18): no job is paused, resumed or moved by it.
    async switchTo(to) {
      const r = await loop.switchTo(to === 'mac' ? self : pair.hubId)
      afterPass()
      return r
    },
    async conflicts() {
      return conflictViews(await client.conflicts(0), syncDir, kindOf, (id) => o.projects.get(id)?.name ?? null)
    },
    async settleConflict(id, restore) {
      await settleConflict({ syncDir, rows: await client.conflicts(0), id, restore, doRestore: (path, rev) => client.restore(path, rev) })
      if (restore) await pass()
    },
    async mcpPlaces(profile) {
      return mcpPlaceViews({ home: o.engine.home(), profile, places: await client.mcpPlaces(), macId: self })
    },
    async setMcpPlace(profile, server, macOnly) {
      await client.setMcpPlace(profile, server, macOnly ? 'here' : 'everywhere')
    },
    poke: () => pass()
  }
}

/** Electron's powerMonitor, as far as the sync needs it. */
export interface PowerEvents {
  on(event: 'suspend' | 'resume', cb: () => void): void
  off(event: 'suspend' | 'resume', cb: () => void): void
}
export type MacOnline = { since(): number | null; stop(): void }

/**
 * Since when the Mac is online, for its missed runs of VPS jobs: the network state sampled on a timer of its own (never
 * from the passes, which take minutes while the VPS hangs), and the sleeps from the power monitor.
 */
export function macOnline(o: { isOnline: () => boolean; power?: PowerEvents; now?: () => number; everyMs?: number }): MacOnline {
  const now = o.now ?? Date.now
  const t = onlineTracker(now(), o.isOnline())
  const suspend = () => t.suspend()
  const resume = () => t.resume(now(), o.isOnline())
  o.power?.on('suspend', suspend)
  o.power?.on('resume', resume)
  const timer = setInterval(() => t.sample(now(), o.isOnline()), o.everyMs ?? 5_000)
  timer.unref?.()
  return {
    since: () => t.since(),
    stop() {
      clearInterval(timer)
      o.power?.off('suspend', suspend)
      o.power?.off('resume', resume)
    }
  }
}

let current: MacSync | null = null
export const setMacSync = (s: MacSync | null): void => {
  current = s
  setGatewayControl(s)
}
export const currentMacSync = (): MacSync | null => current
export const macSyncStatus = (): SyncStatus => current?.status() ?? NOT_PAIRED
