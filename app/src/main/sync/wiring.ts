import { join } from 'node:path'
import type { SecretBox } from '../../core/host'
import { clearHomebaseItem, raiseHomebaseItem } from '../../core/homebase/items'
import { machineId } from '../../core/homebase/machine-id'
import { readHomeState } from '../../core/homebase/state'
import { hubClient, type HubClient } from '../../core/sync/client'
import { conflictPolicy, watchGatewayLog } from '../../core/sync/conflict-watch'
import { setBotRenamedListener, setCronHook, setGatewayGuard } from '../../core/sync/guard'
import { cronSync, httpCronApi } from '../../core/sync/cron-sync'
import { projectSync } from '../../core/sync/project-sync'
import { engineMemorySync } from '../../core/sync/memory-wiring'
import { conflictViews, cronItems, engineConfigSync, mcpPlaceViews, settleConflict } from '../../core/sync/config-wiring'
import { SYNC_DIR } from '../../core/sync/hub-store'
import { ownerOf } from '../../core/sync/gateway'
import { gatewayStartGate, gatewaySync, engineLocalGateway, type GatewaySync } from '../../core/sync/machine'
import { readClientPair } from '../../core/sync/pair'
import { certNotAfter } from '../../core/auth/ping'
import { vpsNet } from './vps-net'
import { corePackId, syncVersion } from '../../core/sync/version'
import { APP_VERSION } from '../../shared/app-version'
import { homeMode } from '../../shared/homebase'
import { NOT_PAIRED, type SwitchResult, type SyncStatus } from '../../shared/sync'
import { setGatewayControl, type GatewayControl } from '../../core/sync/control'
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

export interface MacSync extends GatewayControl {
  /** §8 start gate: before the engine (and its gateway) starts. Bounded by 10 s. */
  gate(): Promise<void>
  start(): void
  stop(): void
  status(): SyncStatus
  switchTo(to: 'mac' | 'vps', force: boolean): Promise<SwitchResult>
  /** One pass now (after the VPS was updated, or the switcher saw it come back). */
  poke(): Promise<void>
}


/**
 * The Mac's part of "Nisso on two machines" (spec 2026-12-12), phase 1: the gateway owners (§8) and the version check
 * (§12) against the hub on the VPS. Null unless home.json is in shared mode and the pairing can be opened.
 */
export function macSync(o: { userData: string; box: SecretBox; http: EngineHttp; engine: Engine; inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>; projects: ProjectStore; importer: Pick<Importer, 'run' | 'map'> | null; prefs: Pick<Prefs, 'botRenamed' | 'botDeleted'>; questions: SyncedSwitch; kanban: SyncedSwitch; fetch?: typeof fetch; certNotAfter?: (origin: string) => Promise<number | null> }): MacSync | null {
  const st = readHomeState(join(o.userData, 'homebase'))
  if (homeMode(st) !== 'shared') return null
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
  const local = engineLocalGateway({ http: o.http, home: () => o.engine.home(), profiles })
  const loop: GatewaySync = gatewaySync({ dataDir: o.userData, self, hub: client, local })
  const kindOf = (id: string): 'mac' | 'vps' | null => (id === self ? 'mac' : id === pair.hubId ? 'vps' : null)
  const syncDir = join(o.userData, SYNC_DIR)
  // Phase 2 (§5, §6): the bots' files and secrets, both ways.
  // Phase 3: one job list; only the selected machine runs the jobs (no selection yet: this Mac, as before the VPS).
  const cron = cronSync({
    syncDir,
    self,
    home: () => o.engine.home(),
    api: httpCronApi(o.http),
    events: cronItems(o.inbox, 'Mac'),
    selected: () => {
      const s = loop.selection()
      return { self: (s.machine ?? self) === self, epoch: s.epoch, forced: s.forced }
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
  const config = engineConfigSync({ between, bots, syncDir, self, isVps: false, key: Buffer.from(pair.key, 'base64'), hub: client, engine: o.engine, profiles, inbox: o.inbox, kindOf, owners: () => loop.state().owners, cron, projects: projectSync({ store: o.projects, cron, questions: o.questions, kanban: o.kanban }) })
  setBotRenamedListener((from, to) => config.renamed(from, to))
  // Phase 4 (§7): the bots' memory, both ways; the VPS's copy is the reference.
  const memory = engineMemorySync({ syncDir, self, isVps: false, hub: client, home: () => o.engine.home(), profiles, layout: builtinLayout(o.userData), dataDir: o.userData, inbox: o.inbox })
  setCronHook({
    elsewhere: (profile, id) => {
      const e = cron.elsewhere(profile, id)
      return e ? { on: 'vps', paused: e.paused } : null
    },
    ownerPause: (profile, id, paused) => cron.ownerPause(profile, id, paused)
  })
  let configOk = false
  setGatewayGuard((profile, platform) => {
    const row = ownerOf(loop.state().owners, profile, platform)
    return row && row.owner !== self ? kindOf(row.owner) : null
  })
  let timer: ReturnType<typeof setTimeout> | null = null
  let watch: { stop(): void } | null = null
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
  const pass = async (): Promise<void> => {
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
    }
  }
  const schedule = (): void => {
    if (stopped) return
    const s = loop.state()
    timer = setTimeout(() => void pass().finally(schedule), s.reachable && !s.skew ? PASS_UP_MS : PASS_DOWN_MS)
    timer.unref?.()
  }

  return {
    async gate() {
      const r = await gatewayStartGate({ dataDir: o.userData, self, home: o.engine.home(), profiles: profiles(), pull: () => client.owners() })
      if (r.stopped.length) console.info(`[sync] start gate: ${r.stopped.length} platform(s) owned by the VPS switched off here`)
    },
    start() {
      config.sweep()
      void pass().finally(schedule)
      watch = watchGatewayLog({
        home: o.engine.home(),
        onConflict: conflictPolicy({
          ownsPlatform: (p) => loop.state().owners.some((r) => r.platform === p && r.owner === self),
          pass,
          tellOwner: () => void raiseHomebaseItem(o.inbox, 'gatewayOther')
        })
      })
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      watch?.stop()
      setGatewayGuard(null)
      setBotRenamedListener(null)
      setCronHook(null)
    },
    status: () => {
      const s = loop.state()
      return { paired: true, here: 'mac', reachable: s.reachable, skew: s.skew, lastContact: client.lastContact(), clockOffset: client.clockOffset(), configSync: configOk, importing, memorySync: memory.status(), otherWaiting: client.waiting(), active: kindOf(loop.active() ?? '') }
    },
    async switchTo(to, force) {
      const r = await loop.switchTo(to === 'mac' ? self : pair.hubId, { force })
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

let current: MacSync | null = null
export const setMacSync = (s: MacSync | null): void => {
  current = s
  setGatewayControl(s)
}
export const currentMacSync = (): MacSync | null => current
export const macSyncStatus = (): SyncStatus => current?.status() ?? NOT_PAIRED
