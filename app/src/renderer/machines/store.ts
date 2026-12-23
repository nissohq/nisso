import { useSyncExternalStore } from 'react'
import type { HomebaseInfo, Peer } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import type { VpsViewApi, VpsViewHost } from '../../shared/vps-view'
import { isMobile, isVpsView } from '../mobile/platform'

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
   * Shared mode: the selected own machine, the one shown (owner decision 2026-12-18): nothing runs or moves by it.
   * Picking a guest host does not change it.
   */
  active: 'mac' | 'vps' | null
  /** Shared mode: this Mac has a key to the VPS. null: not known yet. Without one its web UI has nothing to show. */
  vpsPaired: boolean | null
  /** What of the VPS is on screen: its bots (its own web UI) or its connection and settings (VpsShell). */
  vpsPage: 'bots' | 'setup'
  /** The VPS has a Nisso of its own ("from scratch"): nothing is shared with it, and nothing waits to be connected. */
  separate: boolean
  /** On the VPS's page: the hosts that the Mac around it joined. */
  joined?: VpsViewHost[]
}

/** The sidebar beside the VPS's web UI, a native view that covers everything to its right. */
export const VPS_SIDEBAR_WIDTH = 260

const NONE: HomeView = { info: null, vps: null, vpsUp: null, wantVps: false, shared: false, vpsShown: false, vpsWaiting: null, active: null, vpsPaired: null, vpsPage: 'bots', separate: false }

/** How often the VPS is asked: often while it is down (the strip says "Retrying…"), rarely while it answers. */
export const POLL_DOWN_MS = 15_000
export const POLL_UP_MS = 60_000

interface Store {
  get(): HomeView
  subscribe(cb: () => void): () => void
  refresh(): void
  setWantVps(on: boolean): void
  showVps(on: boolean): void
  setVpsPage(page: 'bots' | 'setup'): void
  /** A VPS has just been added from scratch: its setup page opens as soon as it is known here. */
  openNew(): void
  select(to: 'mac' | 'vps'): void
}

function makeStore(api: NissoApi): Store {
  let now = NONE
  let started = false
  let viewOn = false
  let opening = false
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
        const st = now.shared && !now.separate && api.syncStatus ? await Promise.resolve(api.syncStatus()).catch(() => null) : null
        const waiting = up === true ? (st?.otherWaiting ?? null) : null
        if (now.vps?.id !== vps.id) return
        set({ ...now, vpsUp: up === true, vpsWaiting: waiting, active: st?.active ?? now.active, vpsPaired: now.separate ? true : st ? st.paired !== false : now.vpsPaired })
        syncView()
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
        set({ ...now, info, vps, vpsUp: same ? now.vpsUp : null, wantVps: vps ? now.wantVps : false, shared, vpsShown: shared && !!vps && now.vpsShown, separate: shared && info.separate === true, ...(info.separate ? { vpsPaired: true } : {}) })
        if (opening && vps && shared) {
          opening = false
          set({ ...now, vpsShown: true, wantVps: false, vpsPage: 'setup', active: 'vps' })
        }
        syncView()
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
      set({ ...now, vpsShown: on, wantVps: false, vpsPage: 'bots' })
      syncView()
      // The key may have come or gone since the last look.
      if (on && now.shared) probe()
      if (on) select('vps')
    },
    setVpsPage: (page) => {
      set({ ...now, vpsPage: page })
      syncView()
    },
    openNew: () => {
      opening = true
      load()
    },
    select
  }

  /** The VPS's web UI is there only when it has something to show and nothing of the app's own is in its place. */
  function syncView(): void {
    const want = now.vpsShown && now.vpsPaired !== false && now.vpsPage === 'bots'
    if (want === viewOn) return
    viewOn = want
    void Promise.resolve(want && now.shared ? api.homebaseGuestView(true, VPS_SIDEBAR_WIDTH) : api.homebaseGuestView(want)).catch(() => undefined)
  }

  /**
   * The owner picked one of their machines (shared mode only): it is the one shown, at once, also while the other one
   * does not answer. Nothing is asked, paused, resumed or moved (spec 2026-12-18); the hub notes it when it can.
   */
  function select(to: 'mac' | 'vps'): void {
    if (!now.shared || !now.vps || !api.syncSetActive) return
    set({ ...now, active: to })
    // Nobody else follows the choice.
    if (now.separate) return
    void Promise.resolve()
      .then(() => api.syncSetActive(to))
      .catch(() => undefined)
  }
}

/** On the VPS's own page (renderer/desk): the VPS is on screen, and everything else is the app's around it. */
function makeVpsStore(host: VpsViewApi): Store {
  let now: HomeView = { ...NONE, shared: true, vpsShown: true, vpsUp: true, vpsPaired: true, active: 'vps' }
  let started = false
  const listeners = new Set<() => void>()
  const load = (): void =>
    void host.info().then(
      (i) => {
        now = { ...now, vps: { ...i.vps, kind: 'vps', url: window.location.origin }, separate: i.separate, joined: i.hosts }
        for (const l of listeners) l()
      },
      () => undefined
    )
  return {
    get: () => now,
    subscribe: (cb) => {
      listeners.add(cb)
      if (!started) {
        started = true
        load()
      }
      return () => void listeners.delete(cb)
    },
    refresh: load,
    setWantVps: () => {},
    showVps: (on) => void (on || host.go('mac')),
    setVpsPage: (page) => void (page === 'setup' && host.go('setup')),
    openNew: () => host.go('setup'),
    select: () => {}
  }
}

const stores = new WeakMap<object, Store>()
const NO_STORE: Store = { get: () => NONE, subscribe: () => () => {}, refresh: () => {}, setWantVps: () => {}, showVps: () => {}, setVpsPage: () => {}, openNew: () => {}, select: () => {} }

function store(): Store {
  const api = window.nisso as NissoApi | undefined
  if (!api) return NO_STORE
  let s = stores.get(api)
  if (!s) stores.set(api, (s = isVpsView() && window.nissoHost ? makeVpsStore(window.nissoHost) : makeStore(api)))
  return s
}

export function useHomeView(): HomeView & Omit<Store, 'get' | 'subscribe'> {
  const s = store()
  const v = useSyncExternalStore(s.subscribe, s.get)
  return { ...v, refresh: s.refresh, setWantVps: s.setWantVps, showVps: s.showVps, setVpsPage: s.setVpsPage, openNew: s.openNew, select: s.select }
}

/** Where the home is, from this Mac's point of view (shared mode: both run, so always this Mac). */
export function homeWhere(v: HomeView): 'mac' | 'vps' | 'conflict' {
  const i = v.info
  if (!i || i.mode !== 'builtin') return 'mac'
  if (i.role === 'conflict') return 'conflict'
  return i.role === 'guest' && i.home?.kind === 'vps' ? 'vps' : 'mac'
}
