// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC } from '../../shared/ipc'
import { NOT_PAIRED, SYNC_PROTOCOL } from '../../shared/sync'
import { gatewayHandlers, hubGatewayControl, MAC_RECENT_MS, type GatewayControl } from './control'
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
  const now = 1_000_000_000
  if (macSeenAgo !== null) store.seen(MAC, 'mac', now - macSeenAgo)
  const hub = createHub({ dataDir: dir, self: VPS, store, version: () => ({ protocol: SYNC_PROTOCOL, app: 'x', core: 'none' }), peer: () => MAC, log: () => undefined })
  const ctl = hubGatewayControl({ self: VPS, macId: () => MAC, store, hub: hub.forCaller(VPS), now: () => now })
  return { store, ctl }
}

describe('the VPS side control (the switcher picks what is shown; nothing moves with it)', () => {
  it('switching to the Mac records the selection and nothing else', async () => {
    const { store, ctl } = setup(1000)
    expect(await ctl.switchTo('mac')).toBe('moved')
    expect(store.active()?.machine).toBe(MAC)
    expect(ctl.status()).toMatchObject({ here: 'vps', active: 'mac', reachable: true })
  })

  it('switching while the Mac is asleep needs no confirmation, either way', async () => {
    const { store, ctl } = setup(MAC_RECENT_MS + 1)
    expect(await ctl.switchTo('vps')).toBe('moved')
    expect(store.active()).toEqual({ machine: VPS, epoch: 1 })
    expect(await ctl.switchTo('vps')).toBe('moved')
    expect(store.active()).toEqual({ machine: VPS, epoch: 2 })
    expect(ctl.status()).toMatchObject({ active: 'vps', reachable: false })
  })

  it('without a paired Mac there is nothing to switch to', async () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'ctl-'))
    dirs.push(dir)
    const store = openHubStore(dir)
    stores.push(store)
    const hub = createHub({ dataDir: dir, self: VPS, store, version: () => ({ protocol: SYNC_PROTOCOL, app: 'x', core: 'none' }), log: () => undefined })
    const ctl = hubGatewayControl({ self: VPS, macId: () => null, store, hub: hub.forCaller(VPS) })
    await expect(ctl.switchTo('mac')).rejects.toThrow(/sync\.notPaired/)
    expect(store.active()).toBeNull()
  })
})

describe('the sync channels', () => {
  it('without a control: not paired, a switch refused', async () => {
    const h = gatewayHandlers(() => null)
    expect(h[IPC.syncStatus]()).toEqual(NOT_PAIRED)
    await expect(h[IPC.syncSetActive]('vps', false)).rejects.toThrow(/sync\.notPaired/)
  })

  it('checks the target; an older caller\'s extra argument (the old force) is not passed on', async () => {
    const calls: unknown[][] = []
    const c: GatewayControl = { status: () => NOT_PAIRED, switchTo: async (...a) => (calls.push(a), 'moved') }
    const h = gatewayHandlers(() => c)
    await expect(h[IPC.syncSetActive]('elsewhere', false)).rejects.toThrow()
    expect(await h[IPC.syncSetActive]('mac', true)).toBe('moved')
    expect(calls).toEqual([['mac']])
  })
})
