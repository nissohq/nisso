import { useSyncExternalStore } from 'react'

/**
 * "Replied but not opened yet" tracking for sessions (sidebar rows, top tabs, bots).
 *
 * A session is unread when its last activity is newer than when the user last viewed it. Activity comes from
 * the session list (`lastActive`, polled) and, immediately, from `message.complete` chat events of sessions
 * open in a background tab. The viewed session is marked seen continuously. Sessions never viewed count as seen
 * up to the first launch (the baseline), so an upgrade does not light up the whole history.
 */

const STORAGE_KEY = 'nisso.unread.v2'
/** Seen marks older than this are dropped on save (their sessions are long quiet). */
const KEEP_MS = 60 * 24 * 3600 * 1000

interface Saved {
  baseline: number
  seen: Record<string, number>
}

/** Milliseconds: a reply right after leaving a session (same second) must still count as newer. */
const nowMs = () => Date.now()

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function load(): Saved {
  try {
    const raw = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? 'null') as Partial<Saved> | null
    if (raw && typeof raw.baseline === 'number' && raw.seen && typeof raw.seen === 'object') return { baseline: raw.baseline, seen: { ...raw.seen } }
  } catch {
    /* corrupt: start over */
  }
  return { baseline: nowMs(), seen: {} }
}

export interface UnreadSnapshot {
  /** Stored ids of unread sessions. */
  ids: ReadonlySet<string>
  /** Profiles (bot names) with at least one unread session. */
  profiles: ReadonlySet<string>
}

export function createUnreadStore() {
  const saved = load()
  const activity = new Map<string, { last: number; profile: string }>()
  const profileOf = new Map<string, string>()
  let viewing: string | null = null
  let snap: UnreadSnapshot = { ids: new Set(), profiles: new Set() }
  const listeners = new Set<() => void>()

  const persist = () => {
    const cutoff = nowMs() - KEEP_MS
    for (const [id, t] of Object.entries(saved.seen)) if (t < cutoff) delete saved.seen[id]
    try {
      storage()?.setItem(STORAGE_KEY, JSON.stringify(saved))
    } catch {
      /* not remembered */
    }
  }

  const recompute = () => {
    const ids = new Set<string>()
    const profiles = new Set<string>()
    for (const [id, a] of activity) {
      if (id === viewing) continue
      if (a.last > (saved.seen[id] ?? saved.baseline)) {
        ids.add(id)
        profiles.add(a.profile)
      }
    }
    const eq = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x))
    const same = eq(ids, snap.ids) && eq(profiles, snap.profiles)
    if (same) return
    snap = { ids, profiles }
    for (const l of listeners) l()
  }

  const seen = (id: string) => {
    const t = Math.max(nowMs(), activity.get(id)?.last ?? 0)
    if ((saved.seen[id] ?? 0) >= t) return
    saved.seen[id] = t
    persist()
  }

  return {
    subscribe(cb: () => void) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    getSnapshot: () => snap,
    /** Session list rows: their last activity. */
    noteRows(rows: { id: string; lastActive: number | null; profile: string }[]) {
      for (const r of rows) {
        profileOf.set(r.id, r.profile)
        if (r.lastActive == null) continue
        const prev = activity.get(r.id)
        activity.set(r.id, { last: Math.max(prev?.last ?? 0, r.lastActive * 1000), profile: r.profile })
      }
      if (viewing) seen(viewing)
      recompute()
    },
    /** Which profile a session belongs to (open chat tabs), so its reply events can be attributed. */
    noteProfile(id: string, profile: string) {
      if (id) profileOf.set(id, profile)
    },
    /** A reply finished in this session (live chat event). */
    noteReply(id: string) {
      const profile = profileOf.get(id) ?? activity.get(id)?.profile ?? 'default'
      activity.set(id, { last: Math.max(nowMs(), activity.get(id)?.last ?? 0), profile })
      if (id === viewing) seen(id)
      recompute()
    },
    /** These sessions are gone for good. */
    forget(gone: (id: string) => boolean) {
      if (viewing && gone(viewing)) viewing = null
      for (const m of [activity, profileOf]) for (const id of m.keys()) if (gone(id)) m.delete(id)
      const marks = Object.keys(saved.seen).filter(gone)
      for (const id of marks) delete saved.seen[id]
      if (marks.length) persist()
      recompute()
    },
    /** The session shown right now (null: none); it is marked seen and stays seen while shown. */
    setViewing(id: string | null) {
      if (viewing) seen(viewing)
      viewing = id || null
      if (viewing) seen(viewing)
      recompute()
    }
  }
}

export type UnreadStore = ReturnType<typeof createUnreadStore>

let shared: UnreadStore | null = null
/** The app-wide store (created on first use). */
export function unreadStore(): UnreadStore {
  shared ??= createUnreadStore()
  return shared
}

export function useUnread(): UnreadSnapshot {
  const s = unreadStore()
  return useSyncExternalStore(s.subscribe, s.getSnapshot)
}
