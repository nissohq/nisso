import { useEffect, useSyncExternalStore } from 'react'
import type { NissoApi } from '../../shared/ipc'
import { MAIN_BOT } from '../../shared/main-bot'
import { LIFECYCLE_EVENT, useBotList } from './useBotNames'

/** The stored choice, one for the whole renderer. Until it is read, or when it cannot be: the main bot. */
class PrimaryStore {
  private name = MAIN_BOT
  private listeners = new Set<() => void>()
  /** Grows with each choice made here: what was asked before it is out of date. */
  private chosen = 0
  private offConn: (() => void) | null = null

  constructor(private readonly api: Partial<NissoApi> | undefined) {}

  get = (): string => this.name

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      void this.refresh()
      // It may have been chosen on another screen (the phone, the Mac).
      window.addEventListener('focus', this.refresh)
      // Renamed or deleted here.
      window.addEventListener(LIFECYCLE_EVENT, this.refresh)
      this.offConn = this.api?.onConn?.((c) => void (c.server === 'up' && this.refresh())) ?? null
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size > 0) return
      window.removeEventListener('focus', this.refresh)
      window.removeEventListener(LIFECYCLE_EVENT, this.refresh)
      this.offConn?.()
      this.offConn = null
    }
  }

  refresh = async (): Promise<void> => {
    const { chosen } = this
    try {
      const p = await this.api?.getAppPrefs?.()
      if (p && chosen === this.chosen) this.set(p.primaryBot || MAIN_BOT)
    } catch {
      // what is known stays
    }
  }

  choose = async (name: string): Promise<void> => {
    this.chosen++
    const p = await this.api?.setAppPrefs?.({ primaryBot: name })
    // An older app on the Mac knows nothing of it, and says nothing.
    if (p?.primaryBot !== name) throw new Error('not stored')
    this.set(name)
  }

  private set(name: string): void {
    if (name === this.name) return
    this.name = name
    for (const fn of this.listeners) fn()
  }
}

// Keyed by the api object, so a replaced `window.nisso` (tests) starts from an empty store.
const stores = new WeakMap<object, PrimaryStore>()
const NO_API = {}
function storeOf(api: NissoApi | undefined): PrimaryStore {
  const key = api ?? NO_API
  let s = stores.get(key)
  if (!s) stores.set(key, (s = new PrimaryStore(api)))
  return s
}

/** The bot a new conversation starts with: the owner's choice, or the main bot when that one is gone. */
export function usePrimaryBot(): string {
  const store = storeOf(window.nisso)
  const name = useSyncExternalStore(store.subscribe, store.get)
  const { bots } = useBotList()
  const gone = name !== MAIN_BOT && bots !== null && bots.length > 0 && !bots.some((b) => b.name === name)
  // It may only have another name by now.
  useEffect(() => {
    if (gone) void store.refresh()
  }, [gone, store])
  return gone ? MAIN_BOT : name
}

/** Rejects when it could not be stored. */
export const setPrimaryBot = (name: string): Promise<void> => storeOf(window.nisso).choose(name)
