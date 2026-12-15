// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC } from '../../shared/ipc'
import { NOT_PAIRED, SYNC_PROTOCOL } from '../../shared/sync'
import { gatewayHandlers, hubGatewayControl, MAC_RECENT_MS, type GatewayControl } from './control'
import type { LocalGateway } from './gateway'
import { createHub } from './hub'
import { openHubStore, type HubStore } from './hub-store'

const MAC = '11111111-1111-4111-8111-111111111111'
const VPS = '22222222-2222-4222-8222-222222222222'
const dirs: string[] = []
const stores: HubStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function setup(macSeenAgo: number | null) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'ctl-'))
  dirs.push(dir)
  const store = openHubStore(dir)
  stores.push(store)
  const calls: string[] = []
  const local: LocalGateway = {
    list: async () => [],
    setEnabled: async (p, pl, on) => void calls.push(`${p}/${pl}=${on}`),
    readPairing: () => [],
    writePairing: () => undefined
  }
  const now = 1_000_000_000
  if (macSeenAgo !== null) store.seen(MAC, 'mac', now - macSeenAgo)
  const hub = createHub({ dataDir: dir, self: VPS, store, local, version: () => ({ protocol: SYNC_PROTOCOL, app: 'x', core: 'none' }), peer: () => MAC, log: () => undefined })
  const ctl = hubGatewayControl({ self: VPS, macId: () => MAC, store, hub: hub.forCaller(VPS), now: () => now })
  return { store, ctl, calls }
}

describe('the VPS side control (owner decision 2026-12-12: the selected machine runs every bot)', () => {
  it('switching to the Mac lets go of every bot here at once and records the selection', async () => {
    const { store, ctl, calls } = setup(1000)
    store.claim('finder', 'telegram', VPS)
    store.claim('author', 'discord', VPS)
    expect(await ctl.switchTo('mac', false)).toBe('moved')
    expect(store.owners().map((r) => r.owner)).toEqual([MAC, MAC])
    expect(store.active()?.machine).toBe(MAC)
    expect(calls.sort()).toEqual(['author/discord=false', 'finder/telegram=false'])
    expect(ctl.status()).toMatchObject({ here: 'vps', active: 'mac', reachable: true })
  })

  it('switching to the VPS while the Mac is awake asks the Mac to let go (pending)', async () => {
    const { store, ctl } = setup(1000)
    store.claim('finder', 'telegram', MAC)
    expect(await ctl.switchTo('vps', false)).toBe('pending')
    expect(store.owner('finder', 'telegram')).toMatchObject({ owner: MAC, pendingTo: VPS })
    expect(store.active()?.machine).toBe(VPS)
  })

  it('a sleeping Mac: no switch without the owner confirming; with force every bot runs here', async () => {
    const { store, ctl, calls } = setup(MAC_RECENT_MS + 1)
    store.claim('finder', 'telegram', MAC)
    expect(await ctl.switchTo('vps', false)).toBe('unreachable')
    expect(store.owner('finder', 'telegram')?.owner).toBe(MAC)
    expect(store.active()).toBeNull()
    expect(await ctl.switchTo('vps', true)).toBe('moved')
    expect(store.owner('finder', 'telegram')?.owner).toBe(VPS)
    expect(calls).toEqual(['finder/telegram=true'])
  })

  it('a platform nobody owns yet goes to the selected machine, whoever claims it', () => {
    const { store } = setup(null)
    store.setActive(VPS)
    expect(store.claim('finder', 'telegram', MAC).owner).toBe(VPS)
  })
})

describe('the sync channels', () => {
  it('without a control: not paired, a switch refused', async () => {
    const h = gatewayHandlers(() => null)
    expect(h[IPC.syncStatus]()).toEqual(NOT_PAIRED)
    await expect(h[IPC.syncSetActive]('vps', false)).rejects.toThrow(/sync\.notPaired/)
  })

  it('checks the target; force only when exactly true', async () => {
    const calls: unknown[][] = []
    const c: GatewayControl = { status: () => NOT_PAIRED, switchTo: async (...a) => (calls.push(a), 'moved') }
    const h = gatewayHandlers(() => c)
    await expect(h[IPC.syncSetActive]('elsewhere', false)).rejects.toThrow()
    expect(await h[IPC.syncSetActive]('mac', 'yes')).toBe('moved')
    expect(calls).toEqual([['mac', false]])
  })
})
