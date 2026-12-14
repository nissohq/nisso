import { LocalizedError } from '../../shared/i18n/errors'
import { NOT_PAIRED, type ConflictView, type McpPlaceView, type SwitchResult, type SyncStatus } from '../../shared/sync'
import { IPC } from '../../shared/ipc'
import type { GatewayHub } from './gateway'
import type { HubStore } from './hub-store'

/**
 * "Where the bots run" (owner decision 2026-12-12, superseding ruling 1): the machine selected in the switcher among
 * the owner's own machines runs every messaging bot and every scheduled job. The Mac's switcher, its phone and the
 * VPS's own web UI call the same channels. Each machine sets its own control once its sync is up; without one (a
 * Mac-only user) the channels answer "not paired".
 */
export interface GatewayControl {
  status(): SyncStatus
  /** Selects the machine; `force` only after the owner confirmed switching back while the other one is away. */
  switchTo(to: 'mac' | 'vps', force: boolean): Promise<SwitchResult>
  /** §5.6 and §9 (phase 2): absent before the config sync runs. */
  conflicts?(): Promise<ConflictView[]>
  settleConflict?(id: number, restore: boolean): Promise<void>
  mcpPlaces?(profile: string): Promise<McpPlaceView[]>
  setMcpPlace?(profile: string, server: string, macOnly: boolean): Promise<void>
}

let control: GatewayControl | null = null
export const setGatewayControl = (c: GatewayControl | null): void => {
  control = c
}
export const gatewayControl = (): GatewayControl | null => control

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function gatewayHandlers(get: () => GatewayControl | null = gatewayControl): Record<string, (...a: any[]) => unknown> {
  return {
    [IPC.syncStatus]: () => get()?.status() ?? NOT_PAIRED,
    [IPC.syncSetActive]: async (to: unknown, force: unknown): Promise<SwitchResult> => {
      const c = get()
      if (!c) throw new LocalizedError('sync.notPaired')
      if (to !== 'mac' && to !== 'vps') throw new LocalizedError('ipc.missingName')
      return c.switchTo(to, force === true)
    },
    [IPC.syncConflicts]: async () => (await get()?.conflicts?.()) ?? [],
    [IPC.syncSettleConflict]: async (id: unknown, restore: unknown) => {
      const c = get()
      if (!c?.settleConflict) throw new LocalizedError('sync.notPaired')
      if (typeof id !== 'number' || !Number.isInteger(id)) throw new LocalizedError('sync.conflictGone')
      await c.settleConflict(id, restore === true)
    },
    [IPC.syncMcpPlaces]: async (profile: unknown) => {
      if (typeof profile !== 'string' || !NAME.test(profile)) return []
      return (await get()?.mcpPlaces?.(profile)) ?? []
    },
    [IPC.syncSetMcpPlace]: async (profile: unknown, server: unknown, macOnly: unknown) => {
      const c = get()
      if (!c?.setMcpPlace) throw new LocalizedError('sync.notPaired')
      if (typeof profile !== 'string' || !NAME.test(profile) || typeof server !== 'string' || !server || server.length > 100) throw new LocalizedError('ipc.missingName')
      await c.setMcpPlace(profile, server, macOnly === true)
    }
  }
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/** The Mac counts as reachable from the VPS when it talked to the hub this recently (its passes run every 15-30 s). */
export const MAC_RECENT_MS = 90_000

/**
 * The VPS's own control (its web UI, the phone paired to it): the hub is in process. Switching to the Mac lets go of
 * every bot here at once (the Mac switches them on at its next pass). Switching to the VPS while the Mac is awake asks
 * the Mac to let go (pending); while the Mac has not talked to the hub for MAC_RECENT_MS it needs `force` (ruling 2:
 * by hand only).
 */
export function hubGatewayControl(o: {
  self: string
  macId: () => string | null
  store: Pick<HubStore, 'owner' | 'owners' | 'lastSeen' | 'active'>
  hub: GatewayHub
  now?: () => number
}): GatewayControl {
  const now = o.now ?? Date.now
  const macRecent = (): boolean => {
    const mac = o.macId()
    const seen = mac ? o.store.lastSeen(mac) : null
    return seen !== null && now() - seen < MAC_RECENT_MS
  }
  const kind = (id: string | null | undefined): 'mac' | 'vps' | null => (!id ? null : id === o.self ? 'vps' : id === o.macId() ? 'mac' : null)
  return {
    status: () => {
      const mac = o.macId()
      return {
        paired: true,
        here: 'vps',
        reachable: macRecent(),
        skew: null,
        lastContact: mac ? o.store.lastSeen(mac) : null,
        clockOffset: null,
        configSync: false,
        active: kind(o.store.active()?.machine)
      }
    },
    async switchTo(to, force): Promise<SwitchResult> {
      const mac = o.macId()
      if (!mac) return 'unreachable'
      const target = to === 'vps' ? o.self : mac
      if (to === 'vps' && !macRecent() && !force && o.store.owners().some((r) => r.owner === mac)) return 'unreachable'
      await o.hub.setActive(target)
      let pending = false
      for (const row of o.store.owners()) {
        if (row.owner === target) continue
        if (row.owner === o.self) {
          await o.hub.handover(row.profile, row.platform, target, row.epoch)
        } else if (macRecent()) {
          if ((await o.hub.handover(row.profile, row.platform, o.self, row.epoch)).state === 'pending') pending = true
        } else {
          await o.hub.force(row.profile, row.platform, row.epoch)
        }
      }
      return pending ? 'pending' : 'moved'
    }
  }
}
