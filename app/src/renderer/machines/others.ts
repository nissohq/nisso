import { useMemo, useSyncExternalStore } from 'react'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { allItems, type OtherMachine } from '../../shared/machines-inbox'

const NONE: OtherMachine[] = []

interface Store {
  get(): OtherMachine[]
  subscribe(cb: () => void): () => void
}

/** What waits on the other own machines: in the Mac's window the VPS's, on the VPS's page there the Mac's (desk/start.ts). */
function makeStore(api: NissoApi): Store {
  let now = NONE
  let started = false
  const listeners = new Set<() => void>()
  const set = (m: OtherMachine[] | null | undefined): void => {
    now = Array.isArray(m) && m.length ? m : NONE
    for (const l of listeners) l()
  }
  const load = (): void => {
    let isPushed = false
    const off = api.onOthersInbox?.(() => void (isPushed = true))
    void Promise.resolve()
      .then(() => api.othersInbox?.())
      .then((m) => void (isPushed || set(m)), () => undefined)
      .finally(() => off?.())
  }
  return {
    get: () => now,
    subscribe: (cb) => {
      listeners.add(cb)
      if (!started) {
        started = true
        api.onOthersInbox?.(set)
        load()
        // The VPS's page hears nothing while it is not on screen.
        window.addEventListener('focus', load)
      }
      return () => void listeners.delete(cb)
    }
  }
}

const stores = new WeakMap<object, Store>()
const NO_STORE: Store = { get: () => NONE, subscribe: () => () => {} }

function store(): Store {
  const api = window.nisso as NissoApi | undefined
  if (!api) return NO_STORE
  let s = stores.get(api)
  if (!s) stores.set(api, (s = makeStore(api)))
  return s
}

export function useOthers(): OtherMachine[] {
  const s = store()
  return useSyncExternalStore(s.subscribe, s.get)
}

/** This machine's items and what waits on the others. */
export function useAllItems(own: InboxItem[]): InboxItem[] {
  const others = useOthers()
  return useMemo(() => allItems(own, others), [own, others])
}
