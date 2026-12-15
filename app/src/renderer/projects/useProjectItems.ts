import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { NissoApi } from '../../shared/ipc'
import type { ProjectItems, ProjectSource, ProjectView } from '../../shared/projects'
import { unreadStore } from '../sessions/unread'

const POLL_MS = 60_000
/** However often something changes, it is asked for this rarely. */
const SPACING_MS = 1_000

const SOURCES: readonly ProjectSource[] = ['sessions', 'docs', 'tasks', 'jobs', 'apps']
const NONE: ProjectItems = { sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] }

interface View {
  /** Null until the first answer. */
  items: ProjectItems | null
  /** What could not be read (fully). */
  failed: readonly ProjectSource[]
}

/** What could not be read may be missing from the answer: the rows that are shown stay. */
function merge(old: ProjectItems | null, next: ProjectItems): ProjectItems {
  if (!old) return next
  const out = { ...next }
  const keep = <K extends ProjectSource>(k: K): void => {
    if (next.failed.includes(k) && next[k].length < old[k].length) out[k] = old[k]
  }
  SOURCES.forEach(keep)
  return out
}

/** The items of one project: the page and the sidebar read the same ones, and share one request. */
class ItemsStore {
  private view: View = { items: null, failed: [] }
  private readonly listeners = new Set<() => void>()
  private inflight: Promise<void> | null = null
  private again = false
  private last = 0
  private soon: ReturnType<typeof setTimeout> | null = null
  private poll: ReturnType<typeof setInterval> | null = null

  constructor(private readonly api: NissoApi, private readonly id: string) {}

  get = (): View => this.view

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      this.changed()
      this.poll = setInterval(this.changed, POLL_MS)
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size) return
      if (this.poll) clearInterval(this.poll)
      if (this.soon) clearTimeout(this.soon)
      this.soon = null
    }
  }

  /** Something may be different: asked soon, once for many. */
  changed = (): void => {
    if (this.soon) return
    const wait = this.last + SPACING_MS - Date.now()
    if (wait <= 0 && !this.inflight) return void this.reload()
    this.soon = setTimeout(() => {
      this.soon = null
      void this.reload()
    }, Math.max(wait, 0))
  }

  /** Asked now. Done when an answer is there that was asked for after this call. */
  reload = (): Promise<void> => {
    if (this.inflight) {
      this.again = true
      return this.inflight
    }
    this.inflight = this.load().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async load(): Promise<void> {
    do {
      this.again = false
      this.last = Date.now()
      try {
        const next = await this.api.projectItems(this.id)
        unreadStore().noteRows(next.sessions)
        this.set({ items: merge(this.view.items, next), failed: next.failed })
      } catch {
        this.set({ items: this.view.items ?? NONE, failed: SOURCES })
      }
    } while (this.again)
  }

  private set(view: View): void {
    this.view = view
    for (const fn of this.listeners) fn()
  }
}

// By the api object, so that a replaced `window.nisso` (tests) starts with nothing.
const stores = new WeakMap<object, Map<string, ItemsStore>>()
function storeOf(id: string): ItemsStore {
  const api = window.nisso
  let of = stores.get(api)
  if (!of) stores.set(api, (of = new Map()))
  let s = of.get(id)
  if (!s) of.set(id, (s = new ItemsStore(api, id)))
  return s
}

export interface ProjectItemsView extends View {
  reload(): Promise<void>
}

const NO_VIEW: View = { items: null, failed: [] }
const NO_STORE = { get: () => NO_VIEW, subscribe: () => () => {}, changed: () => {}, reload: async () => {} }

/** Null: of none, and nothing is read. */
export function useProjectItems(project: ProjectView | null): ProjectItemsView {
  const store = project ? storeOf(project.id) : NO_STORE
  const view = useSyncExternalStore(store.subscribe, store.get)
  // Another object means that something of the project has changed. The first one is asked for by the store.
  const seen = useRef(project)
  useEffect(() => {
    const before = seen.current
    seen.current = project
    if (before !== project && before?.id === project?.id) store.changed()
  }, [project, store])
  const board = project?.board
  useEffect(() => {
    const onBoard = (slug: string): void => {
      if (slug === board || store.get().items?.tasks.some((x) => x.board === slug)) store.changed()
    }
    // A part of the api is missing from an older one.
    const offs = [window.nisso.onBoardChanged?.(onBoard), window.nisso.onAppsChanged?.(store.changed)]
    return () => {
      for (const off of offs) if (typeof off === 'function') off()
    }
  }, [store, board])
  return { ...view, reload: store.reload }
}
