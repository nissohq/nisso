import type { StateFile } from '../../main/state-file'
import { HOMEBASE_ITEM_KEY } from '../homebase/items'

/** The bot-facing block reason (English: bots read it, not the owner). */
export const WAITING_FOR_MAC = 'Waiting for the Mac (hands offline).'
export const HANDS_WATCH_EVERY_MS = 60_000

export interface HandsKanban {
  tasksFor(bots: string[]): Promise<{ board: string; id: string; status: string }[]>
  setBlocked(board: string, id: string, reason: string): Promise<void>
  setReady(board: string, id: string): Promise<void>
}

export interface HandsWatchOptions {
  probe: () => Promise<boolean>
  kanban: HandsKanban
  handsBots: () => string[]
  inbox: { raise(key: string): void; clear(key: string): void }
  /** `{ offline, blocked }`, so a restart resumes exactly the tasks this watch blocked. */
  store: StateFile
  everyMs?: number
}

interface WatchState {
  offline: boolean
  blocked: { board: string; id: string }[]
}

export interface HandsWatch {
  tick(): Promise<void>
  start(): void
  stop(): void
}

/**
 * Own decision: the watch blocks proactively (the engine ssh backend's own error text is not matchable reliably).
 * Mac away: running/ready tasks of hands bots → blocked, ids recorded, `homebase:macOffline` raised.
 * Mac back: exactly the recorded ids → ready, item cleared.
 */
export function createHandsWatch(o: HandsWatchOptions): HandsWatch {
  const key = HOMEBASE_ITEM_KEY.macOffline
  const load = (): WatchState => {
    const s = o.store.read<Partial<WatchState>>({})
    return { offline: s.offline === true, blocked: Array.isArray(s.blocked) ? s.blocked : [] }
  }
  let busy = false
  let timer: ReturnType<typeof setInterval> | null = null

  async function tick(): Promise<void> {
    if (busy) return
    busy = true
    try {
      const up = await o.probe().catch(() => false)
      const st = load()
      if (!up) {
        const bots = o.handsBots()
        if (bots.length) {
          const tasks = await o.kanban.tasksFor(bots)
          for (const t of tasks) {
            if (t.status !== 'running' && t.status !== 'ready') continue
            if (st.blocked.some((b) => b.board === t.board && b.id === t.id)) continue
            await o.kanban.setBlocked(t.board, t.id, WAITING_FOR_MAC)
            st.blocked.push({ board: t.board, id: t.id })
            o.store.write(st)
          }
        }
        if (!st.offline) {
          st.offline = true
          o.store.write(st)
          o.inbox.raise(key)
        }
        return
      }
      if (!st.offline && st.blocked.length === 0) return
      for (const b of [...st.blocked]) {
        await o.kanban.setReady(b.board, b.id)
        st.blocked = st.blocked.filter((x) => !(x.board === b.board && x.id === b.id))
        o.store.write(st)
      }
      o.store.write({ offline: false, blocked: [] })
      o.inbox.clear(key)
    } finally {
      busy = false
    }
  }

  return {
    tick,
    start() {
      if (timer) return
      timer = setInterval(() => void tick().catch((e) => console.error('Hands watch failed:', e instanceof Error ? e.message : e)), o.everyMs ?? HANDS_WATCH_EVERY_MS)
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    }
  }
}
