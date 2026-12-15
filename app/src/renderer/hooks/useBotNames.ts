import { useEffect, useSyncExternalStore } from 'react'
import type { BotName, BotStatus } from '../../shared/home'
import type { BotLifecycle } from '../../shared/bots'
import type { ConnState, NissoApi } from '../../shared/ipc'
import { botLabel } from '../../shared/main-bot'

/** Retry delays after a failed fetch while someone is still showing the list. */
const RETRY_MS = [2_000, 5_000, 10_000]

interface Snap {
  /** The status list; null = never loaded. */
  bots: BotStatus[] | null
  /** Names for pickers and lookups: the status list once loaded, before that the fast profiles call. */
  names: BotName[] | null
  /** The last fetch failed (a stale list, if any, is kept). */
  failed: boolean
  /** A fetch is in flight. */
  loading: boolean
}

/**
 * One bot list for the whole renderer: every consumer (Home, Bots, inbox, Vault…) reads
 * the same snapshot and shares one in-flight `bots()` call. A failed fetch is retried, and an empty or
 * failed list is refetched as soon as the connection reports up + signed in.
 */
class BotsStore {
  private snap: Snap = { bots: null, names: null, failed: false, loading: false }
  private listeners = new Set<() => void>()
  private inflight: Promise<void> | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private attempts = 0
  private offConn: (() => void) | null = null

  constructor(private readonly api: NissoApi) {}

  get = (): Snap => this.snap

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      this.offConn = this.api.onConn?.((c: ConnState) => {
        if (c.server === 'up' && c.auth === 'signed-in' && (this.snap.bots === null || this.snap.failed)) void this.refresh()
      }) ?? null
      if (this.snap.bots === null || this.snap.failed) void this.refresh()
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size === 0) {
        this.offConn?.()
        this.offConn = null
        this.clearRetry()
      }
    }
  }

  /** Fetch now (joins the call already in flight). */
  refresh = (): Promise<void> => {
    this.clearRetry()
    this.inflight ??= this.load().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async load(): Promise<void> {
    this.set({ loading: true })
    if (this.snap.names === null && this.api.botProfiles) {
      void this.api
        .botProfiles()
        .then((n) => {
          if (this.snap.bots === null && Array.isArray(n) && n.length > 0) this.set({ names: n })
        })
        .catch(() => {})
    }
    try {
      const b = await this.api.bots()
      this.attempts = 0
      const bots = Array.isArray(b) ? b : []
      this.set({ bots, names: bots, failed: false, loading: false })
    } catch {
      this.set({ failed: true, loading: false })
      if (this.listeners.size > 0) {
        const ms = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]
        this.retry = setTimeout(() => void this.refresh(), ms)
      }
    }
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
  }

  private set(patch: Partial<Snap>): void {
    this.snap = { ...this.snap, ...patch }
    for (const fn of this.listeners) fn()
  }
}

// Keyed by the api object, so a replaced `window.nisso` (tests) starts from an empty store.
const stores = new WeakMap<object, BotsStore>()
const NO_API = {} as NissoApi
function storeOf(api: NissoApi): BotsStore {
  let s = stores.get(api)
  if (!s) stores.set(api, (s = new BotsStore(api)))
  return s
}

/**
 * The shared bot list. `bots` is null until the first successful fetch; `loading` is true until then
 * while a fetch is running (pickers show "Loading bots…"). `pollMs` additionally refreshes on an
 * interval while mounted (Home's office view, the Bots page).
 */
export function useBotList(pollMs?: number): Snap & { refresh: () => Promise<void> } {
  const store = storeOf(window.nisso ?? NO_API)
  const snap = useSyncExternalStore(store.subscribe, store.get)
  useEffect(() => {
    if (!pollMs) return
    const t = setInterval(() => void store.refresh(), pollMs)
    return () => clearInterval(t)
  }, [store, pollMs])
  return { ...snap, loading: snap.bots === null && (snap.loading || !snap.failed), refresh: store.refresh }
}

/** Bot names for pickers and lookups (empty until loaded or when it fails). */
export function useBots(): BotName[] {
  return useBotList().names ?? EMPTY
}
const EMPTY: BotName[] = []

/** profile name -> bot display name (falls back to the raw name when missing). */
export function botNamesOf(bots: readonly BotName[]): (name: string) => string {
  const names: Record<string, string> = Object.fromEntries(bots.map((b) => [b.name, b.displayName]))
  return (name) => botLabel(name, names[name])
}

export function useBotNames(): (name: string) => string {
  return botNamesOf(useBots())
}

/** Fired by pause/resume/delete (bots/actions/PauseFlow) after the change. */
export const LIFECYCLE_EVENT = 'nisso:bot-lifecycle-changed'

// ---- lifecycle (paused / gateway running), app-side state per bot ----

const NO_LIFE: ReadonlyMap<string, BotLifecycle> = new Map()

class LifecycleStore {
  private snap: ReadonlyMap<string, BotLifecycle> = NO_LIFE
  private listeners = new Set<() => void>()
  private inflight: Promise<void> | null = null
  constructor(private readonly api: NissoApi) {}
  get = (): ReadonlyMap<string, BotLifecycle> => this.snap
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      void this.refresh()
      window.addEventListener(LIFECYCLE_EVENT, this.onChanged)
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size === 0) window.removeEventListener(LIFECYCLE_EVENT, this.onChanged)
    }
  }
  // Pause / resume / delete / create: re-read at once so the list, sidebar and page agree.
  private onChanged = (): void => {
    void this.refresh()
    void storeOf(this.api).refresh()
  }
  refresh = (): Promise<void> => {
    this.inflight ??= Promise.resolve()
      .then(() => this.api.botLifecycle?.())
      .then((rows) => this.set(new Map((Array.isArray(rows) ? rows : []).map((r) => [r.name, r]))))
      // No lifecycle info (older main, or a failing call): the list works without pause knowledge.
      .catch(() => this.set(NO_LIFE))
      .finally(() => {
        this.inflight = null
      })
    return this.inflight
  }
  private set(next: ReadonlyMap<string, BotLifecycle>): void {
    this.snap = next
    for (const fn of this.listeners) fn()
  }
}
const lifeStores = new WeakMap<object, LifecycleStore>()
function lifeStoreOf(api: NissoApi): LifecycleStore {
  let s = lifeStores.get(api)
  if (!s) lifeStores.set(api, (s = new LifecycleStore(api)))
  return s
}

/** Paused / gateway state per bot name, refreshed every `pollMs` while mounted. `refresh()` after a create/delete/pause. */
export function useBotLifecycle(pollMs = 15_000): { life: ReadonlyMap<string, BotLifecycle>; refresh: () => Promise<void> } {
  const store = lifeStoreOf(window.nisso)
  const life = useSyncExternalStore(store.subscribe, store.get)
  useEffect(() => {
    if (!pollMs) return
    const t = setInterval(() => void store.refresh(), pollMs)
    return () => clearInterval(t)
  }, [store, pollMs])
  return { life, refresh: store.refresh }
}
