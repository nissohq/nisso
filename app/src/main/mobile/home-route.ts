import { join } from 'node:path'
import WebSocket from 'ws'
import { readMachineId } from '../../core/homebase/machine-id'
import { readHomeState, readHomeStateDetailed, roleOf } from '../../core/homebase/state'
import type { HomeAnswer } from '../../shared/homebase'
import { createGuestProxy } from './proxy'
import type { BridgeOpts } from './server'

/** Whether another machine is the home, so that a phone pairs with that one; also when it cannot be told which one is. */
export function guestOfAnother(dataDir: string): boolean {
  const { state, corrupt } = readHomeStateDetailed(join(dataDir, 'homebase'))
  return corrupt || roleOf(state, readMachineId(dataDir) ?? '') === 'guest'
}

/**
 * The bridge's homebase part for a data dir (the Mac's userData or the VPS's brain dir): `GET /api/home` reads
 * home.json per request (nothing at start), and only a machine that started as a guest gets the proxy to the home.
 */
export function bridgeHomebase(dataDir: string, guest: boolean, f: typeof fetch = fetch): Pick<BridgeOpts, 'homeState' | 'proxy'> {
  const dir = join(dataDir, 'homebase')
  const homeState = (): HomeAnswer | null => {
    const s = readHomeState(dir)
    if (!s) return null
    return { home: s.home, generation: s.generation, url: s.peers.find((p) => p.id === s.home)?.url ?? '' }
  }
  if (!guest) return { homeState }
  return {
    homeState,
    proxy: createGuestProxy({
      homeUrl: () => homeState()?.url || null,
      isGuest: () => {
        const s = readHomeState(dir)
        const self = readMachineId(dataDir)
        return !!s && !!self && roleOf(s, self) === 'guest'
      },
      fetch: f,
      wsConnect: (url, headers) => new WebSocket(url, { headers })
    })
  }
}
