import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

/** A list is taken from memory for this long. */
const FRESH_MS = 30_000

interface Entry {
  /** When it was asked for. */
  at: number
  value: unknown
}

/** Lists that many cards look something up in: whoever needs the same one shares a request. */
class Lists {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<() => void>()

  get = (key: string | null): unknown => (key === null ? null : (this.entries.get(key)?.value ?? null))

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /** Asks for it unless that was done at `since` or later. */
  need(key: string, since: number, load: () => Promise<unknown>): void {
    const old = this.entries.get(key)
    if (old && old.at >= since) return
    const entry: Entry = { at: Date.now(), value: old?.value ?? null }
    this.entries.set(key, entry)
    void Promise.resolve()
      .then(load)
      .then((value) => {
        if (this.entries.get(key) !== entry) return
        entry.value = value ?? null
        this.listeners.forEach((fn) => fn())
      })
      // It stays unknown until something needs it again.
      .catch(() => {})
  }
}

// By the api object, so that a replaced `window.nisso` (tests) starts with nothing.
const all = new WeakMap<object, Lists>()
function listsOf(api: object): Lists {
  let l = all.get(api)
  if (!l) all.set(api, (l = new Lists()))
  return l
}

/**
 * The list under `key`, null until it is known. When what is looked for is not in a list from memory, it is asked for
 * once more: it may have been made since. `key` null: nothing is asked for.
 */
export function useListed<T>(key: string | null, load: () => Promise<T>, has: (list: T) => boolean): T | null {
  const lists = listsOf(window.nisso)
  const list = useSyncExternalStore(lists.subscribe, useCallback(() => lists.get(key), [lists, key])) as T | null
  const isFound = list === null || has(list)
  const since = useRef(0)
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    since.current ||= Date.now()
    if (key !== null) lists.need(key, isFound ? since.current - FRESH_MS : since.current, () => loadRef.current())
  }, [lists, key, isFound])
  return list
}
