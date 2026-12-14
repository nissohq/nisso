import { useSyncExternalStore } from 'react'
import type { HomebaseInfo, Peer } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import { isMobile } from '../mobile/platform'

/**
 * What the machine switcher knows of the own machines: the homebase state (which machine is the home) and whether the
 * VPS answers. One store per api object (as `useGuestConnections`), shared by the sidebar and the strips.
 */
export interface HomeView {
  info: HomebaseInfo | null
  /** The VPS peer, when there is one. */
  vps: Peer | null
  /** null: not asked yet. */
  vpsUp: boolean | null
  /** The user picked the VPS while it did not answer: the amber strip shows until it answers or they go back. */
  wantVps: boolean
  /** Spec 2026-12-12: both machines run (home.json mode 'shared'); the switcher only changes the screen. */
  shared: boolean
  /** Shared mode: the VPS's own window is on screen (the switcher picked it). */
  vpsShown: boolean
  /** Shared mode: the VPS's open inbox items at its last answer (§10), or null. */
  vpsWaiting: number | null
  /**
   * Shared mode: the selected own machine, where every messaging bot and scheduled job runs (owner decision
   * 2026-12-12). Picking a guest host does not change it.
   */
  active: 'mac' | 'vps' | null
  /** Picking the Mac while the VPS (running the bots) does not answer: the owner is asked before the Mac takes over. */
  askBack: boolean
}

const NONE: HomeView = { info: null, vps: null, vpsUp: null, wantVps: false, shared: false, vpsShown: false, vpsWaiting: null, active: null, askBack: false }

/** How often the VPS is asked: often while it is down (the strip says "Retrying…"), rarely while it answers. */
export const POLL_DOWN_MS = 15_000
export const POLL_UP_MS = 60_000

interface Store {
  get(): HomeView
  subscribe(cb: () => void): () => void
  refresh(): void
  setWantVps(on: boolean): void
  showVps(on: boolean): void
  select(to: 'mac' | 'vps', force?: boolean): void
  cancelBack(): void
}

function makeStore(api: NissoApi): Store {
  let now = NONE
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const set = (v: HomeView): void => {
    now = v
    for (const l of listeners) l()
  }
  const probe = (): void => {
    clearTimeout(timer)
    const vps = now.vps
    if (!vps) return
    Promise.resolve()
      .then(() => api.homebasePeerReachable(vps.id))
      .catch(() => false)
      .then(async (up) => {
        if (now.vps?.id !== vps.id) return
        const st = now.shared && api.syncStatus ? await Promise.resolve(api.syncStatus()).catch(() => null) : null
        const waiting = up === true ? (st?.otherWaiting ?? null) : null
        if (now.vps?.id !== vps.id) return
        set({ ...now, vpsUp: up === true, vpsWaiting: waiting, active: st?.active ?? now.active })
        timer = setTimeout(probe, up === true ? POLL_UP_MS : POLL_DOWN_MS)
      })
  }
  const load = (): void => {
    if (!api.homebaseInfo) return
    Promise.resolve()
      .then(() => api.homebaseInfo())
      .then((info) => {
        if (!info) return
        const vps = info.mode === 'builtin' ? (info.peers.find((p) => p.kind === 'vps') ?? null) : null
        const same = vps?.id === now.vps?.id
        const shared = info.homeMode === 'shared'
        set({ ...now, info, vps, vpsUp: same ? now.vpsUp : null, wantVps: vps ? now.wantVps : false, shared, vpsShown: shared && !!vps && now.vpsShown })
        if (vps && (!same || now.vpsUp === null)) probe()
      })
      .catch(() => undefined)
  }
  const start = (): void => {
    if (started || isMobile()) return
    started = true
    load()
    // A move ends with a relaunch, but an added VPS does not: look again whenever the window comes back.
    window.addEventListener('focus', load)
  }
  return {
    get: () => now,
    subscribe: (cb) => {
      listeners.add(cb)
      start()
      return () => void listeners.delete(cb)
    },
    refresh: () => {
      load()
      probe()
    },
    setWantVps: (on) => {
      set({ ...now, wantVps: on })
      if (on) probe()
    },
    showVps: (on) => {
      if (on && !now.vps) return
      set({ ...now, vpsShown: on, wantVps: false })
      void Promise.resolve(api.homebaseGuestView(on)).catch(() => undefined)
      if (on) select('vps')
    },
    select,
    cancelBack: () => set({ ...now, askBack: false })
  }

  /** The owner's machine changed (shared mode only): the bots and scheduled jobs follow, through the hub's handover. */
  function select(to: 'mac' | 'vps', force = false): void {
    if (!now.shared || !now.vps || !api.syncSetActive) return
    set({ ...now, askBack: false })
    Promise.resolve()
      .then(() => api.syncSetActive(to, force))
      .then((r) => {
        if (r === 'unreachable') {
          if (to === 'mac') set({ ...now, askBack: true })
          return
        }
        set({ ...now, active: to })
      })
      .catch(() => undefined)
  }
}

const stores = new WeakMap<object, Store>()
const NO_STORE: Store = { get: () => NONE, subscribe: () => () => {}, refresh: () => {}, setWantVps: () => {}, showVps: () => {}, select: () => {}, cancelBack: () => {} }

function store(): Store {
  const api = window.nisso as NissoApi | undefined
  if (!api) return NO_STORE
  let s = stores.get(api)
  if (!s) stores.set(api, (s = makeStore(api)))
  return s
}

export function useHomeView(): HomeView & Omit<Store, 'get' | 'subscribe'> {
  const s = store()
  const v = useSyncExternalStore(s.subscribe, s.get)
  return { ...v, refresh: s.refresh, setWantVps: s.setWantVps, showVps: s.showVps, select: s.select, cancelBack: s.cancelBack }
}

/** Where the home is, from this Mac's point of view (shared mode: both run, so always this Mac). */
export function homeWhere(v: HomeView): 'mac' | 'vps' | 'conflict' {
  const i = v.info
  if (!i || i.mode !== 'builtin') return 'mac'
  if (i.role === 'conflict') return 'conflict'
  return i.role === 'guest' && i.home?.kind === 'vps' ? 'vps' : 'mac'
}
