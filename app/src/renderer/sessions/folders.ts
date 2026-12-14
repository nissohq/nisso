import { useSyncExternalStore } from 'react'
import { getI18n } from 'react-i18next'

/**
 * Sidebar folders for conversations. The engine has no folder concept, so they live on this machine
 * (localStorage). A member keeps the title/profile it was filed with, so the folder still lists it when
 * the conversation is older than the loaded pages of the session list.
 */
export interface SessionFolder {
  id: string
  name: string
  collapsed?: boolean
}
export interface FolderMember {
  folder: string
  title: string
  profile: string
}
export interface FolderState {
  folders: SessionFolder[]
  /** session id -> membership */
  members: Record<string, FolderMember>
}

const EMPTY: FolderState = { folders: [], members: {} }
const newId = () => `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

function read(key: string): FolderState {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null')
    if (!raw || !Array.isArray(raw.folders) || typeof raw.members !== 'object' || !raw.members) return EMPTY
    const folders = raw.folders
      .filter((f: any) => f && typeof f.id === 'string' && typeof f.name === 'string')
      .map((f: any) => ({ id: f.id, name: f.name, ...(f.collapsed ? { collapsed: true } : {}) }))
    const ids = new Set(folders.map((f: SessionFolder) => f.id))
    const members: Record<string, FolderMember> = {}
    for (const [sid, m] of Object.entries<any>(raw.members)) {
      if (m && ids.has(m.folder)) members[sid] = { folder: m.folder, title: String(m.title ?? ''), profile: typeof m.profile === 'string' ? m.profile : 'default' }
    }
    return { folders, members }
  } catch {
    return EMPTY
  }
}

/** A folder store persisted under its own localStorage key (the session list and the project list each have one). */
export function createFolderStore(key: string) {
  let state: FolderState | null = null
  const listeners = new Set<() => void>()
  const get = () => (state ??= read(key))
  function set(next: FolderState) {
    state = next
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      /* not persisted */
    }
    for (const l of listeners) l()
  }
  return {
    get,
    subscribe(l: () => void) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    /** Creates a folder and returns its id. */
    create(name: string): string {
      const id = newId()
      const s = get()
      set({ ...s, folders: [...s.folders, { id, name: name.trim() || getI18n().t('sessions.newFolder') }] })
      return id
    },
    rename(id: string, name: string) {
      const n = name.trim()
      if (!n) return
      const s = get()
      set({ ...s, folders: s.folders.map((f) => (f.id === id ? { ...f, name: n } : f)) })
    },
    toggle(id: string) {
      const s = get()
      set({ ...s, folders: s.folders.map((f) => (f.id === id ? { ...f, collapsed: !f.collapsed } : f)) })
    },
    /** Removes the folder; its conversations go back to the date list. */
    remove(id: string) {
      const s = get()
      set({ folders: s.folders.filter((f) => f.id !== id), members: Object.fromEntries(Object.entries(s.members).filter(([, m]) => m.folder !== id)) })
    },
    move(sessionId: string, folder: string | null, info?: { title: string; profile: string }) {
      const s = get()
      const members = { ...s.members }
      if (!folder || !s.folders.some((f) => f.id === folder)) delete members[sessionId]
      else members[sessionId] = { folder, title: info?.title ?? members[sessionId]?.title ?? '', profile: info?.profile ?? members[sessionId]?.profile ?? 'default' }
      set({ ...s, members })
    },
    /** Keeps a member's remembered title current (called with freshly loaded rows). */
    noteTitles(rows: { id: string; title: string }[]) {
      const s = get()
      let changed = false
      const members = { ...s.members }
      for (const r of rows) {
        const m = members[r.id]
        if (m && r.title && m.title !== r.title) {
          members[r.id] = { ...m, title: r.title }
          changed = true
        }
      }
      if (changed) set({ ...s, members })
    },
    forget(sessionId: string) {
      const s = get()
      if (!s.members[sessionId]) return
      const members = { ...s.members }
      delete members[sessionId]
      set({ ...s, members })
    },
    /** Test hook. */
    reset() {
      state = null
    }
  }
}

export type FolderStore = ReturnType<typeof createFolderStore>
export const folderStore = createFolderStore('nisso.sessionFolders')

export function useFolders(store: FolderStore = folderStore): FolderState {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}
