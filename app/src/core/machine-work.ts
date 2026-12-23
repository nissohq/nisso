import type { SessionListItem } from '../shared/chat'
import type { BoardInfo, BoardView } from '../shared/home'
import type { OtherWork } from '../shared/machines-inbox'

/** So long an answer is good for: the lists are asked for much more often. */
const FRESH_MS = 60_000
export const WORK_SESSIONS = 30
export const WORK_TASKS = 100

export interface MachineWorkDeps {
  profiles(): string[]
  sessions(profile: string): Promise<{ sessions: SessionListItem[] }>
  boards(): Promise<BoardInfo[]>
  board(slug: string): Promise<Pick<BoardView, 'columns'>>
}

const clip = (s: string): string => s.trim().replace(/\s+/g, ' ').slice(0, 200)

async function collect(d: MachineWorkDeps): Promise<OtherWork> {
  const [bySession, byBoard] = await Promise.all([
    Promise.all(d.profiles().map(async (profile) => (await d.sessions(profile)).sessions.map((s) => ({ ...s, profile: s.profile || profile })))),
    d.boards().then((l) => Promise.all(l.map(async (b) => ({ slug: b.slug, columns: (await d.board(b.slug)).columns }))))
  ])
  return {
    sessions: bySession
      .flat()
      .sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
      .slice(0, WORK_SESSIONS)
      .map((s) => ({ id: s.id, profile: s.profile, title: clip(s.title || s.preview || ''), at: s.lastActive ?? 0 })),
    tasks: byBoard
      .flatMap((b) => b.columns.flatMap((c) => c.tasks.map((t) => ({ board: b.slug, id: t.id, title: clip(t.title), status: c.name, assignee: t.assignee ?? null }))))
      .filter((t) => t.status !== 'done' && t.status !== 'archived')
      .slice(0, WORK_TASKS)
  }
}

/**
 * The conversations and the open tasks of this machine, as the owner's other machine lists them. Never waited for: it
 * gives what it has and reads again when that is old. Null: not read yet.
 */
export function machineWork(d: MachineWorkDeps, o: { now?: () => number; onChange?: () => void } = {}): () => OtherWork | null {
  const now = o.now ?? Date.now
  let work: OtherWork | null = null
  let at = -Infinity
  let running = false
  return () => {
    if (!running && now() - at >= FRESH_MS) {
      running = true
      // An engine that is down keeps what it had, and is not asked again at once.
      void collect(d)
        .then(
          (w) => {
            const isNew = JSON.stringify(w) !== JSON.stringify(work)
            work = w
            if (isNew) o.onChange?.()
          },
          () => undefined
        )
        .finally(() => {
          at = now()
          running = false
        })
    }
    return work
  }
}
