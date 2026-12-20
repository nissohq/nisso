import type { ChatStart } from '../chat/start'
import { isRemote } from '../../shared/sharing-guest'
import { createContext, useContext, useSyncExternalStore } from 'react'

/**
 * One open tab in the Orca-style top tab strip. `snippet` (a chat code block) and `image` (an inline
 * attachment) carry their content and are never persisted: they can be large and are reopened from their source.
 */
export type PaneTab =
  /** `edit`: a document in the editor, not only shown. */
  | { id: string; title: string; kind: 'file'; path: string; edit?: boolean }
  | { id: string; title: string; kind: 'url'; url: string }
  | { id: string; title: string; kind: 'item'; itemKey: string }
  | { id: string; title: string; kind: 'task'; board: string; taskId: string }
  | { id: string; title: string; kind: 'snippet'; code: string; language?: string }
  | { id: string; title: string; kind: 'image'; dataUrl: string }
  /** `send`: the draft is sent as the first message when the tab opens (dropped once the conversation exists). */
  | { id: string; title: string; kind: 'chat'; sessionId: string; profile: string; draft?: string; send?: boolean; start?: ChatStart }

/** `Omit` over each member of the union (plain `Omit<PaneTab,'id'>` would collapse it). */
export type NewPaneTab = PaneTab extends infer T ? (T extends PaneTab ? Omit<T, 'id'> : never) : never

export interface PaneColumn {
  id: string
  tabs: PaneTab[]
  /** The tab this column shows. */
  active: string | null
}

export interface PaneState {
  /** Side-by-side groups, each with its own tab strip; one column = the plain tab bar. */
  columns: PaneColumn[]
  activeColumn: string | null
  /** Column widths in px, used as flex weights; empty or stale means equal shares. */
  widths: number[]
  /** The section page (route) fills the main area instead of the tabs; the tabs stay open. */
  page: boolean
  /** Derived: every open tab, column by column. */
  tabs: PaneTab[]
  /** Derived: the focused tab (the active column's), or null while the section page shows. */
  active: string | null
}

export interface OpenOpts {
  /** Open it in a new column to the right of the focused one (⌘-click); at most MAX_COLUMNS. */
  newColumn?: boolean
  /**
   * Open in the focused tab's place instead of a new tab (the default for picking a session or bot).
   * An already-open identical tab is still just focused; with no focused tab it is appended.
   */
  inPlace?: boolean
  /**
   * Chat tabs: other stored ids of the same conversation (its compression chain). An open tab on any of
   * them is the same conversation: it is focused and moved to the new id instead of opening a second tab.
   */
  sameAs?: string[]
}

export interface PaneStore {
  getState(): PaneState
  subscribe(cb: () => void): () => void
  open(tab: NewPaneTab, opts?: OpenOpts): void
  close(tabId: string): void
  /** Selects a tab (and its column); leaves the section page. */
  focus(tabId: string): void
  /** Shows the section page (route) instead of the tabs; tabs stay open. */
  deselect(): void
  closeWhere(pred: (tab: PaneTab) => boolean): void
  retitle(tabId: string, title: string): void
  /** A new-conversation chat tab adopts its created session id in place (same tab id and position). */
  retarget(tabId: string, sessionId: string): void
  /** A file tab follows its file to `path` (moved or renamed elsewhere), with the new name as its title. */
  repath(tabId: string, path: string): void
  /** An empty new conversation goes to another bot, with what was written so far. Its view is mounted anew. */
  giveTo(tabId: string, profile: string, kept: { draft?: string; start?: ChatStart }): void
  /** Moves a tab into a new column right of its own (split). False when it cannot (alone in its column, or no room). */
  split(tabId: string): boolean
  /** Moves a tab to another column (drag between tab strips), at `index` or the end. */
  moveTab(tabId: string, columnId: string, index?: number): void
  setWidths(px: number[]): void
  /** Folds columns into their neighbour until each gets at least MIN_COLUMN_PX. */
  fit(totalPx: number): void
}

export const MAX_COLUMNS = 3
export const MIN_COLUMN_PX = 320
const STORAGE_KEY = 'nisso.pane.v1'

let seq = 0
const newId = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`

/** Two tabs are "the same" when they show the same thing: reopening focuses the existing one. */
function identity(t: NewPaneTab | PaneTab): string {
  switch (t.kind) {
    case 'file':
      return `file:${t.path}${t.edit ? ':edit' : ''}`
    case 'url':
      return `url:${t.url}`
    case 'item':
      return `item:${t.itemKey}`
    case 'task':
      return `task:${t.board}:${t.taskId}`
    case 'snippet':
      return `snippet:${t.language ?? ''}:${t.code}`
    case 'image':
      return `image:${t.dataUrl}`
    case 'chat':
      // Two new conversations are only the same one when they will be in the same project.
      return `chat:${t.profile}:${t.sessionId}${!t.sessionId && t.start?.project ? `:${t.start.project}` : ''}`
  }
}

// Nothing of a lent bot's conversation is kept on this machine, not even its title.
const persistable = (t: PaneTab) => t.kind !== 'snippet' && t.kind !== 'image' && !(t.kind === 'chat' && isRemote(t.profile))

type Core = Pick<PaneState, 'columns' | 'activeColumn' | 'widths' | 'page'>

/** Drops empty columns (and their widths), repairs the active pointers and fills in the derived fields. */
function finish(s: Core, preferColumn?: number): PaneState {
  const keep = s.columns.map((c) => c.tabs.length > 0)
  const columns = s.columns
    .filter((_, i) => keep[i])
    .map((c) => (c.tabs.some((t) => t.id === c.active) ? c : { ...c, active: c.tabs.at(-1)?.id ?? null }))
  const widths = s.widths.length === s.columns.length ? s.widths.filter((_, i) => keep[i]) : []
  let activeColumn = s.activeColumn
  if (!columns.some((c) => c.id === activeColumn)) {
    const i = Math.min(Math.max(preferColumn ?? columns.length - 1, 0), columns.length - 1)
    activeColumn = columns[i]?.id ?? null
  }
  const col = columns.find((c) => c.id === activeColumn)
  return {
    columns, activeColumn, widths, page: s.page || columns.length === 0,
    tabs: columns.flatMap((c) => c.tabs),
    active: s.page || !col ? null : col.active
  }
}

const EMPTY = finish({ columns: [], activeColumn: null, widths: [], page: true })

/** Saved without content tabs (snippet, image); the section-page flag is not kept. */
function forStorage(s: PaneState) {
  const f = finish({ ...s, columns: s.columns.map((c) => ({ ...c, tabs: c.tabs.filter(persistable) })) })
  return { columns: f.columns, activeColumn: f.activeColumn, widths: f.widths }
}

function validTab(t: unknown): t is PaneTab {
  if (!t || typeof t !== 'object') return false
  const o = t as Record<string, unknown>
  if (typeof o.id !== 'string' || typeof o.title !== 'string') return false
  switch (o.kind) {
    case 'file':
      return typeof o.path === 'string'
    case 'url':
      return typeof o.url === 'string'
    case 'item':
      return typeof o.itemKey === 'string'
    case 'task':
      return typeof o.board === 'string' && typeof o.taskId === 'string'
    case 'chat':
      return typeof o.sessionId === 'string' && typeof o.profile === 'string'
    default:
      return false
  }
}

function restore(storage: Storage | null): PaneState {
  if (!storage) return EMPTY
  try {
    const raw = JSON.parse(storage.getItem(STORAGE_KEY) ?? 'null') as Record<string, any> | null
    if (!raw || typeof raw !== 'object') return EMPTY
    let columns: PaneColumn[] = []
    if (Array.isArray(raw.columns)) {
      for (const c of raw.columns.slice(0, MAX_COLUMNS)) {
        if (!c || typeof c.id !== 'string' || !Array.isArray(c.tabs)) continue
        const tabs = c.tabs.filter(validTab)
        if (tabs.length) columns.push({ id: c.id, tabs, active: tabs.some((t: PaneTab) => t.id === c.active) ? c.active : tabs.at(-1)!.id })
      }
    } else if (Array.isArray(raw.tabs)) {
      // The single-strip format: one column.
      const tabs = raw.tabs.filter(validTab)
      if (tabs.length) columns = [{ id: newId('c'), tabs, active: tabs.some((t: PaneTab) => t.id === raw.active) ? raw.active : tabs.at(-1)!.id }]
    }
    if (!columns.length) return EMPTY
    const widths = Array.isArray(raw.widths) && raw.widths.length === columns.length && raw.widths.every((w: unknown) => typeof w === 'number' && w > 0) ? raw.widths : []
    const activeColumn = columns.some((c) => c.id === raw.activeColumn) ? raw.activeColumn : columns.at(-1)!.id
    return finish({ columns, activeColumn, widths, page: false })
  } catch {
    return EMPTY
  }
}

/** Removes a tab from a column; the neighbour (right, else left) becomes its shown tab. */
function without(col: PaneColumn, tabId: string): PaneColumn {
  const i = col.tabs.findIndex((t) => t.id === tabId)
  if (i < 0) return col
  const tabs = col.tabs.filter((t) => t.id !== tabId)
  const active = col.active === tabId ? (tabs[i] ?? tabs[i - 1])?.id ?? null : col.active
  return { ...col, tabs, active }
}

export function createPaneStore(storage: Storage | null): PaneStore {
  let state = restore(storage)
  const listeners = new Set<() => void>()

  const set = (next: Core, preferColumn?: number) => {
    state = finish(next, preferColumn)
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(forStorage(state)))
    } catch {
      /* storage unavailable: tabs just are not remembered */
    }
    for (const l of listeners) l()
  }

  const find = (tabId: string) => state.columns.find((c) => c.tabs.some((t) => t.id === tabId)) ?? null

  const focus = (tabId: string) => {
    const col = find(tabId)
    if (!col || (!state.page && col.active === tabId && state.activeColumn === col.id)) return
    set({ ...state, page: false, activeColumn: col.id, columns: state.columns.map((c) => (c === col ? { ...c, active: tabId } : c)) })
  }

  /** A new column right of `afterIndex`, taking an equal share of the width. */
  const withNewColumn = (col: PaneColumn, afterIndex: number): Core => {
    const cols = [...state.columns]
    cols.splice(afterIndex + 1, 0, col)
    const n = state.columns.length
    const avg = state.widths.length === n && n > 0 ? state.widths.reduce((a, b) => a + b, 0) / n : 0
    const widths = avg ? [...state.widths.slice(0, afterIndex + 1), avg, ...state.widths.slice(afterIndex + 1)] : []
    return { columns: cols, activeColumn: col.id, widths, page: false }
  }

  const store: PaneStore = {
    getState: () => state,
    subscribe(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    open(tab, opts) {
      const key = identity(tab)
      // A message to send opens its own conversation: an empty "New conversation" tab of that bot must not swallow it.
      const existing = tab.kind === 'chat' && tab.send ? undefined : state.tabs.find((t) => identity(t) === key)
      if (existing) {
        // Focus only: the existing title stays (e.g. a task tab already renamed to the loaded task title).
        focus(existing.id)
        return
      }
      if (tab.kind === 'chat' && tab.sessionId && opts?.sameAs?.length) {
        const ids = new Set(opts.sameAs)
        const same = state.tabs.find((t) => t.kind === 'chat' && t.profile === tab.profile && t.sessionId && ids.has(t.sessionId))
        if (same) {
          focus(same.id)
          store.retarget(same.id, tab.sessionId)
          return
        }
      }
      const full = { ...tab, id: newId('t') } as PaneTab
      const cols = state.columns
      const ai = Math.max(0, cols.findIndex((c) => c.id === state.activeColumn))
      if (cols.length === 0) {
        set({ columns: [{ id: newId('c'), tabs: [full], active: full.id }], activeColumn: null, widths: [], page: false })
        return
      }
      if (opts?.newColumn && cols.length < MAX_COLUMNS) {
        set(withNewColumn({ id: newId('c'), tabs: [full], active: full.id }, ai))
        return
      }
      // ⌘-click with every column in use: the neighbour right of the focused one (else left) gets it.
      const target = opts?.newColumn ? cols[ai + 1] ?? cols[ai - 1] ?? cols[ai] : cols[ai]
      const at = opts?.inPlace && !state.page && target.id === state.activeColumn ? target.tabs.findIndex((t) => t.id === target.active) : -1
      // In place: a fresh id, so the replaced tab's view (and its error boundary) is remounted.
      const tabs = at >= 0 ? target.tabs.map((t, i) => (i === at ? full : t)) : [...target.tabs, full]
      set({ ...state, page: false, activeColumn: target.id, columns: cols.map((c) => (c === target ? { ...c, tabs, active: full.id } : c)) })
    },
    close(tabId) {
      const col = find(tabId)
      if (!col) return
      const index = state.columns.indexOf(col)
      set({ ...state, columns: state.columns.map((c) => (c === col ? without(c, tabId) : c)) }, index - 1)
    },
    focus,
    deselect() {
      if (!state.page) set({ ...state, page: true })
    },
    closeWhere(pred) {
      if (!state.tabs.some(pred)) return
      // The section page stays shown; a surviving focused tab stays focused.
      set({ ...state, columns: state.columns.map((c) => c.tabs.filter(pred).reduce((acc, t) => without(acc, t.id), c)) })
    },
    retarget(tabId, sessionId) {
      const col = find(tabId)
      const tab = col?.tabs.find((t) => t.id === tabId)
      if (!col || !tab || tab.kind !== 'chat' || tab.sessionId === sessionId) return
      // Once the conversation exists its opening draft is spent: a reopened tab must not put it back (or send it again).
      const next = { ...tab, sessionId, draft: undefined, send: undefined, start: undefined }
      const key = identity(next)
      const dup = state.tabs.find((t) => t.id !== tabId && identity(t) === key)
      if (dup) {
        // The conversation is already open elsewhere: keep that tab, drop this duplicate.
        focus(dup.id)
        store.close(tabId)
        return
      }
      set({ ...state, columns: state.columns.map((c) => (c === col ? { ...c, tabs: c.tabs.map((t) => (t.id === tabId ? next : t)) } : c)) })
    },
    repath(tabId, path) {
      const col = find(tabId)
      const tab = col?.tabs.find((t) => t.id === tabId)
      if (!col || !tab || tab.kind !== 'file' || tab.path === path) return
      const next = { ...tab, path, title: path.split('/').pop() || path }
      const key = identity(next)
      const dup = state.tabs.find((t) => t.id !== tabId && identity(t) === key)
      if (dup) {
        // Already open there: keep that tab, drop this one.
        focus(dup.id)
        store.close(tabId)
        return
      }
      set({ ...state, columns: state.columns.map((c) => (c === col ? { ...c, tabs: c.tabs.map((t) => (t.id === tabId ? next : t)) } : c)) })
    },
    giveTo(tabId, profile, kept) {
      const col = find(tabId)
      const tab = col?.tabs.find((t) => t.id === tabId)
      if (!col || !tab || tab.kind !== 'chat' || tab.sessionId || tab.profile === profile) return
      const next: PaneTab = { ...tab, ...kept, id: newId('t'), profile, send: undefined }
      set({ ...state, columns: state.columns.map((c) => (c === col ? { ...c, active: c.active === tabId ? next.id : c.active, tabs: c.tabs.map((t) => (t.id === tabId ? next : t)) } : c)) })
    },
    retitle(tabId, title) {
      const col = find(tabId)
      const tab = col?.tabs.find((t) => t.id === tabId)
      if (!col || !tab || tab.title === title) return
      set({ ...state, columns: state.columns.map((c) => (c === col ? { ...c, tabs: c.tabs.map((t) => (t.id === tabId ? { ...t, title } : t)) } : c)) })
    },
    split(tabId) {
      const col = find(tabId)
      if (!col || col.tabs.length < 2 || state.columns.length >= MAX_COLUMNS) return false
      const tab = col.tabs.find((t) => t.id === tabId)!
      const index = state.columns.indexOf(col)
      const next = withNewColumn({ id: newId('c'), tabs: [tab], active: tab.id }, index)
      next.columns = next.columns.map((c) => (c.id === col.id ? without(c, tabId) : c))
      set(next)
      return true
    },
    moveTab(tabId, columnId, index) {
      const from = find(tabId)
      const to = state.columns.find((c) => c.id === columnId)
      if (!from || !to) return
      const tab = from.tabs.find((t) => t.id === tabId)!
      const columns = state.columns.map((c) => {
        let x = c.id === from.id ? without(c, tabId) : c
        if (c.id === to.id) {
          const tabs = x.tabs.filter((t) => t.id !== tabId)
          const at = index === undefined ? tabs.length : Math.max(0, Math.min(index, tabs.length))
          tabs.splice(at, 0, tab)
          x = { ...x, tabs, active: tab.id }
        }
        return x
      })
      set({ ...state, columns, activeColumn: to.id, page: false })
    },
    setWidths(px) {
      if (px.length !== state.columns.length) return
      set({ ...state, widths: px.map((w) => Math.max(MIN_COLUMN_PX, Math.round(w))) })
    },
    fit(totalPx) {
      let cols = state.columns
      if (cols.length <= 1 || totalPx >= MIN_COLUMN_PX * cols.length) return
      while (cols.length > 1 && totalPx < MIN_COLUMN_PX * cols.length) {
        const [first, second, ...rest] = cols
        cols = [{ ...second, tabs: [...first.tabs, ...second.tabs] }, ...rest]
      }
      set({ ...state, columns: cols, widths: [] })
    }
  }
  return store
}

const PaneStoreContext = createContext<PaneStore | null>(null)
export const PaneStoreProvider = PaneStoreContext.Provider

export function usePaneStore(): PaneStore {
  const store = useContext(PaneStoreContext)
  if (!store) throw new Error('usePane must be used inside PaneStoreProvider')
  return store
}

export interface UsePane extends PaneState {
  open: PaneStore['open']
  close: PaneStore['close']
  focus: PaneStore['focus']
  deselect: PaneStore['deselect']
  split: PaneStore['split']
  moveTab: PaneStore['moveTab']
  setWidths: PaneStore['setWidths']
}

/** Live pane state plus its actions. */
export function usePane(): UsePane {
  const store = usePaneStore()
  const state = useSyncExternalStore(store.subscribe, store.getState)
  return {
    ...state, open: store.open, close: store.close, focus: store.focus, deselect: store.deselect,
    split: store.split, moveTab: store.moveTab, setWidths: store.setWidths
  }
}
