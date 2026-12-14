import { join } from 'node:path'
import { createAdmin } from '../../main/admin/admin'
import type { EngineHttp } from '../../main/engine-api/http'
import { nissoProfileHome } from '../move/nisso'
import type { GatewayOwner, GatewayPlace, SkewReason } from '../../shared/sync'
import { HubSkew, HubUnreachable, type HubClient } from './client'
import {
  effectiveOwners,
  enforceKnownOwners,
  gateConfigs,
  moveGateway,
  ownerMap,
  readOwnerCache,
  readPairingFiles,
  reconcileGateways,
  writeOwnerCache,
  writePairingFiles,
  type GatewayHub,
  type LocalGateway,
  type OwnerCache
} from './gateway'
import { SYNC_DIR } from './hub-store'

/**
 * Platforms that do not poll a shared account: local listeners (each machine's own port) and Nisso's own surfaces.
 * Every other messaging platform is owned by one machine (spec 2026-12-12 §8).
 */
export const UNOWNED_PLATFORMS: ReadonlySet<string> = new Set(['api_server', 'webhook', 'msgraph_webhook', 'local', 'a2a', 'relay', 'ntfy'])

/** This machine's messaging platforms through its own engine (the same calls as the bot's Messaging tab). */
export function engineLocalGateway(o: { http: EngineHttp; home: () => string; profiles: () => string[] }): LocalGateway {
  const admin = createAdmin(o.http)
  const homeOf = (profile: string): string => nissoProfileHome(o.home(), profile)
  return {
    async list() {
      const out: { profile: string; platform: string; enabled: boolean }[] = []
      for (const profile of o.profiles()) {
        for (const p of await admin.messagingPlatforms(profile)) {
          if (!p.configured || UNOWNED_PLATFORMS.has(p.id)) continue
          out.push({ profile, platform: p.id, enabled: p.enabled })
        }
      }
      return out
    },
    // Straight to the engine (not admin.updatePlatform, whose guard refuses a platform another machine owns: a handover
    // switches one on only after the hub committed it here).
    setEnabled: async (profile, platform, on) => {
      await o.http.send('PUT', `/api/messaging/platforms/${encodeURIComponent(platform)}`, { profile, enabled: on }, { profile })
    },
    readPairing: (profile, platform) => readPairingFiles(homeOf(profile), platform),
    writePairing: (profile, platform, files) => writePairingFiles(homeOf(profile), platform, files)
  }
}

export interface GatewaySyncState {
  reachable: boolean
  skew: SkewReason
  /** The owners this machine acts on (the hub's, or the last known with its own takeovers on top). */
  owners: GatewayOwner[]
  /** The other machine's last contact with the hub (hub side only). */
  lastError: string | null
}

/**
 * One machine's gateway loop (both machines run it; the VPS against its in-process hub). Each pass: tell the hub
 * about takeovers made while it was unreachable, reconcile against its owner table, and remember the owners for the
 * start gate. With the hub unreachable only the last known owners are enforced; nothing is claimed or moved.
 */
export function gatewaySync(o: {
  dataDir: string
  self: string
  hub: GatewayHub | HubClient
  local: LocalGateway
  log?: (m: string) => void
}) {
  const syncDir = join(o.dataDir, SYNC_DIR)
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  let state: GatewaySyncState = { reachable: false, skew: null, owners: effectiveOwners(readOwnerCache(syncDir)), lastError: null }
  const isClient = (h: GatewayHub | HubClient): h is HubClient => 'hello' in h

  async function pass(): Promise<GatewaySyncState> {
    const cache = readOwnerCache(syncDir)
    try {
      if (isClient(o.hub)) {
        const hi = await o.hub.hello()
        if (hi.skew) throw new HubSkew(hi.skew, hi.version)
      }
      // A switch back made offline first, then the takeovers (they carry the epoch they were based on).
      if (cache.forcedActive) await o.hub.setActive(cache.forcedActive)
      for (const f of cache.forced) {
        const done = await o.hub.force(f.profile, f.platform, f.epoch).catch(() => null)
        log(`gateway ${f.profile}/${f.platform}: offline takeover ${done ? 'accepted' : 'refused (the hub moved on)'}`)
      }
      const owners = await o.hub.owners()
      const r = await reconcileGateways({ self: o.self, hub: o.hub, local: o.local, owners, previous: cache.forced.length ? [] : cache.owners })
      for (const x of r.stopped) log(`gateway ${x.profile}/${x.platform}: owned by the other machine, stopped here`)
      // The selected machine gathers every platform (a switch made elsewhere, a platform claimed before the switch).
      const sel = await o.hub.active()
      const active = sel?.machine ?? null
      let asked = 0
      if (active === o.self) {
        for (const row of r.claimed.length || r.released.length ? await o.hub.owners() : owners) {
          if (row.owner === o.self || row.pendingTo) continue
          await moveGateway({ self: o.self, hub: o.hub, local: o.local, row, to: o.self }).catch(() => null)
          asked++
        }
      }
      const after = r.claimed.length || r.released.length || asked ? await o.hub.owners() : owners
      writeOwnerCache(syncDir, { owners: after, forced: [], at: Date.now(), active, activeEpoch: sel?.epoch ?? null, forcedActive: null })
      state = { reachable: true, skew: null, owners: after, lastError: null }
    } catch (e) {
      const skew = e instanceof HubSkew ? e.skew : null
      const owners = effectiveOwners(cache)
      try {
        await enforceKnownOwners({ self: o.self, local: o.local, owners })
      } catch {
        /* The engine is not up: the start gate covers the next start */
      }
      state = { reachable: !(e instanceof HubUnreachable), skew, owners, lastError: e instanceof Error ? e.message : String(e) }
      if (!(e instanceof HubUnreachable) && !skew) log(`gateway pass failed: ${state.lastError}`)
    }
    return state
  }

  return {
    pass,
    state: () => state,
    /**
     * The owner's button: move a platform to `to`. With the hub unreachable only a takeover by this machine is
     * possible, and only by hand (`force`): it is remembered and told to the hub first when it answers again.
     */
    /** The selected machine with its epoch (null epoch: switched to offline, or never set). */
    selection: (): { machine: string | null; epoch: number | null; forced: boolean } => {
      const c = readOwnerCache(syncDir)
      return c.forcedActive ? { machine: c.forcedActive, epoch: null, forced: true } : { machine: c.active ?? null, epoch: c.activeEpoch ?? null, forced: false }
    },
    /** The selected machine at the last contact (or the one switched to offline). */
    active: (): string | null => {
      const c = readOwnerCache(syncDir)
      return c.forcedActive ?? c.active ?? null
    },
    /**
     * The switcher picked one of the owner's machines (2026-12-12 owner decision): every messaging bot goes there,
     * each through the numbered handover. With the hub unreachable only a switch back to this machine is possible,
     * and only by hand (`force`): remembered, and set on the hub first when it answers again.
     */
    async switchTo(to: string, opts: { force?: boolean } = {}): Promise<'moved' | 'pending' | 'unreachable'> {
      try {
        await o.hub.setActive(to)
        let pending = false
        for (const row of await o.hub.owners()) {
          if (row.owner === to) continue
          const r = await moveGateway({ self: o.self, hub: o.hub, local: o.local, row, to })
          if (r.state === 'pending') pending = true
        }
        await pass()
        return pending ? 'pending' : 'moved'
      } catch (e) {
        if (!(e instanceof HubUnreachable) || !opts.force || to !== o.self) return 'unreachable'
        const cache = readOwnerCache(syncDir)
        const forced = effectiveOwners(cache).map((row) => ({ ...row, owner: o.self, pendingTo: null }))
        writeOwnerCache(syncDir, { ...cache, forced, forcedActive: o.self })
        for (const row of forced) await o.local.setEnabled(row.profile, row.platform, true).catch(() => undefined)
        state = { ...state, owners: effectiveOwners(readOwnerCache(syncDir)) }
        log(`switched back here with the hub unreachable (${forced.length} platform(s))`)
        return 'moved'
      }
    },
    async move(profile: string, platform: string, to: string, opts: { force?: boolean } = {}): Promise<'moved' | 'pending' | 'stale' | 'unreachable'> {
      const cache = readOwnerCache(syncDir)
      const row = ownerMap(effectiveOwners(cache)).get(`${profile}\u0000${platform}`)
      if (!row) return 'stale'
      try {
        const r = await moveGateway({ self: o.self, hub: o.hub, local: o.local, row, to })
        if (r.state === 'stale') return 'stale'
        await pass()
        return r.state === 'committed' ? 'moved' : 'pending'
      } catch (e) {
        if (!(e instanceof HubUnreachable) || !opts.force || to !== o.self) return 'unreachable'
        const forced: GatewayOwner = { ...row, owner: o.self, pendingTo: null }
        writeOwnerCache(syncDir, { ...cache, forced: [...cache.forced.filter((f) => f.profile !== profile || f.platform !== platform), forced] })
        await o.local.setEnabled(profile, platform, true)
        state = { ...state, owners: effectiveOwners(readOwnerCache(syncDir)) }
        log(`gateway ${profile}/${platform}: taken over here with the hub unreachable`)
        return 'moved'
      }
    },
    /** The places for the UI: every owned row and every platform switched on here, from this machine's view. */
    async places(kindOf: (machine: string) => 'mac' | 'vps' | null): Promise<GatewayPlace[]> {
      const rows = ownerMap(state.owners)
      const out = new Map<string, GatewayPlace>()
      for (const r of rows.values()) out.set(`${r.profile}\u0000${r.platform}`, { profile: r.profile, platform: r.platform, owner: kindOf(r.owner), stale: !state.reachable, moving: !!r.pendingTo })
      try {
        for (const p of await o.local.list()) {
          const k = `${p.profile}\u0000${p.platform}`
          if (!out.has(k) && p.enabled) out.set(k, { profile: p.profile, platform: p.platform, owner: null, stale: !state.reachable, moving: false })
        }
      } catch {
        /* The engine is not up: the owner rows only */
      }
      return [...out.values()].sort((a, b) => a.profile.localeCompare(b.profile) || a.platform.localeCompare(b.platform))
    }
  }
}

export type GatewaySync = ReturnType<typeof gatewaySync>

/**
 * The start gate (§8): before this machine's gateway starts, wait for one successful pull of the owners (bounded:
 * `waitMs`, 10 s by default), or use the last known ones; then switch off in each bot's config.yaml every platform
 * another machine owns. Nothing here needs the engine.
 */
export async function gatewayStartGate(o: {
  dataDir: string
  self: string
  home: string
  profiles: string[]
  /** null on the hub itself (its own table is the truth). */
  pull: (() => Promise<GatewayOwner[]>) | null
  waitMs?: number
}): Promise<{ owners: GatewayOwner[]; fromHub: boolean; stopped: { profile: string; platform: string }[] }> {
  const syncDir = join(o.dataDir, SYNC_DIR)
  const cache: OwnerCache = readOwnerCache(syncDir)
  let owners = effectiveOwners(cache)
  let fromHub = false
  if (o.pull) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), o.waitMs ?? 10_000)
    })
    const got = await Promise.race([o.pull().catch(() => null), timeout])
    clearTimeout(timer)
    if (got) {
      // An offline takeover stays on top until the hub has heard of it (the loop's first pass).
      owners = effectiveOwners({ ...cache, owners: got })
      writeOwnerCache(syncDir, { ...cache, owners: got, at: Date.now() })
      fromHub = true
    }
  }
  const homes = o.profiles.map((profile) => ({ profile, home: nissoProfileHome(o.home, profile) }))
  return { owners, fromHub, stopped: gateConfigs(homes, owners, o.self) }
}
