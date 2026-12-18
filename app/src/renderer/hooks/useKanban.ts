import { useSyncExternalStore } from 'react'
import type { AppPrefs } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'

/** The last known choice, so that a start with the kanban off does not show its places for a moment. */
const KEY = 'nisso.kanban'

const remembered = (): boolean => {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

/** The switch, one for the whole renderer. Until it is read, or when it cannot be: as it was last time, at first on. */
class KanbanStore {
  private on = remembered()
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | null = null

  constructor(private readonly api: Partial<NissoApi> | undefined) {}

  get = (): boolean => this.on

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      void this.refresh()
      // The phone gets no event of a change on the Mac.
      window.addEventListener('focus', this.refresh)
      this.off = this.api?.onAppPrefs?.(this.take) ?? null
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size > 0) return
      window.removeEventListener('focus', this.refresh)
      this.off?.()
      this.off = null
    }
  }

  private refresh = async (): Promise<void> => {
    try {
      const p = await this.api?.getAppPrefs?.()
      if (p) this.take(p)
    } catch {
      // what is known stays
    }
  }

  private take = (p: Pick<AppPrefs, 'kanban'>): void => {
    const on = p.kanban !== false
    try {
      localStorage.setItem(KEY, on ? '1' : '0')
    } catch {
      /* only the first moment of the next start is lost */
    }
    if (on === this.on) return
    this.on = on
    for (const fn of this.listeners) fn()
  }
}

// Keyed by the api object, so a replaced `window.nisso` (tests) starts from an empty store.
const stores = new WeakMap<object, KanbanStore>()
const NO_API = {}

/** Whether the app has a kanban (Settings › General). Off hides its places; a link to a task still opens it. */
export function useKanban(): boolean {
  const key = window.nisso ?? NO_API
  let s = stores.get(key)
  if (!s) stores.set(key, (s = new KanbanStore(window.nisso)))
  return useSyncExternalStore(s.subscribe, s.get)
}
