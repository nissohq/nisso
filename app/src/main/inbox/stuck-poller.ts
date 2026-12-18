import { EventEmitter } from 'node:events'
import { tMain } from '../i18n'
import type { StuckTask } from '../../shared/home'
import { isHumanCreator, STRANDED_KEY, taskOfQuestion, type InboxItem } from '../../shared/inbox'
import type { CreatorLookup, InboxStore } from './store'

export type StuckStore = Pick<InboxStore, 'items' | 'upsertStuck' | 'firstSeenMany' | 'lastAskedAt' | 'forgetFirstSeen' | 'wasNotified' | 'markNotified'>

const WARNING_AFTER_S = 2 * 3600
const FORGET_AFTER_S = 3600
const MAX_CREATORS = 1000
/** Tasks the dispatcher never starts: one system problem, folded into a single item instead of one per task. */
const STRANDED = 'stranded_in_ready'
export { STRANDED_KEY }
const RANK = { warning: 1, error: 2, critical: 3 } as const

/** Kanban diagnostics (stuck tasks) -> `stuck` items in the inbox. Emits 'items' with the newly added items. */
export class StuckPoller extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null
  private inflight: Promise<InboxItem[]> | null = null
  /** `board\u0000task` -> created_by; a task's creator never changes. */
  private readonly creators = new Map<string, string | null>()

  /** `now` returns unix seconds (same unit as the store). */
  constructor(
    private readonly fetch: () => Promise<StuckTask[]>,
    private readonly store: StuckStore,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    /** Who created the task; without it every stuck task counts as the user's. */
    private readonly creatorOf?: CreatorLookup
  ) {
    super()
  }

  start(intervalMs = 5 * 60_000): void {
    if (this.timer) return
    void this.pollOnce()
    this.timer = setInterval(() => void this.pollOnce(), intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  pollOnce(): Promise<InboxItem[]> {
    if (!this.inflight) {
      this.inflight = this.poll()
        .then((items) => {
          if (items.length) {
            try {
              this.emit('items', items)
            } catch (e) {
              console.error('[stuck-poller] items consumer threw', e)
            }
          }
          return items
        })
        .finally(() => {
          this.inflight = null
        })
    }
    return this.inflight
  }

  private async poll(): Promise<InboxItem[]> {
    let tasks: StuckTask[]
    try {
      tasks = await this.fetch()
    } catch (e) {
      console.warn('[stuck-poller] fetch failed', e)
      return []
    }
    const now = this.now()
    const keyOf = (t: { board: string; id: string }) => `stuck:${t.board}:${t.id}`
    const inRamVar = new Set(this.store.items().filter((i) => i.kind !== 'stuck' && !i.closed).map((i) => i.key))
    const open = tasks.filter((t) => t.kind !== STRANDED && !inRamVar.has(`kanban:${t.board}:${t.id}`))
    // A bot's own sub-task being stuck is its orchestrator's problem; an unreadable creator counts as the user's.
    const mine = await Promise.all(open.map((t) => this.creator(t).then(isHumanCreator)))
    // Read only now: a question may have opened meanwhile.
    const current = this.store.items()
    const priorStuck = new Set(current.filter((i) => i.kind === 'stuck').map((i) => i.key))
    const asked = new Set(current.map(taskOfQuestion).flatMap((q) => (q ? [keyOf({ board: q.board, id: q.taskId })] : [])))
    /** What the engine reports is from before the owner's question ended, so its age is the time spent waiting. */
    const isRested = (t: StuckTask) => {
      const at = this.store.lastAskedAt(keyOf(t))
      return at !== undefined && t.at <= at && now - at < WARNING_AFTER_S
    }
    const candidates = open.filter((t, i) => mine[i] && !asked.has(keyOf(t)))
    const unstarted = tasks.filter((t) => t.kind === STRANDED && !asked.has(keyOf(t)))
    const stranded = unstarted.filter((t) => !isRested(t))
    // The rested ones too, so that they are not forgotten before their time is up.
    const prevSeen = this.store.firstSeenMany([...candidates, ...unstarted.filter(isRested)].map(keyOf), now)
    const items: InboxItem[] = []
    for (const t of candidates) {
      const key = keyOf(t)
      if (isRested(t) || (t.severity === 'warning' && now - (prevSeen.get(key) ?? now) < WARNING_AFTER_S)) continue
      items.push({
        key,
        kind: 'stuck',
        title: t.title,
        who: t.assignee ?? 'default',
        board: t.board,
        taskId: t.id,
        at: t.at || now,
        firstAt: prevSeen.get(key),
        stuck: { kind: t.kind, severity: t.severity, detail: t.detail, status: t.status, more: t.more }
      })
    }
    if (stranded.length) {
      const top = stranded.reduce((a, b) => (RANK[b.severity] > RANK[a.severity] ? b : a))
      const firstAt = this.store.firstSeenMany([STRANDED_KEY], now).get(STRANDED_KEY)
      items.push({
        key: STRANDED_KEY,
        kind: 'stuck',
        title: tMain('home.stranded.title', { count: stranded.length }),
        // The orchestrator's profile: it owns the dispatcher's queue.
        who: 'default',
        at: Math.max(...stranded.map((t) => t.at || now)),
        firstAt,
        stuck: {
          kind: STRANDED,
          severity: top.severity,
          detail: tMain('home.stranded.detail'),
          status: 'ready',
          more: 0,
          tasks: stranded.map((t) => ({ id: t.id, board: t.board, title: t.title, assignee: t.assignee ?? null }))
        }
      })
    }
    const added = this.store.upsertStuck(items)
    this.store.forgetFirstSeen(FORGET_AFTER_S)
    const out: InboxItem[] = []
    for (const it of added) {
      // Escalation of a known item always reports; a key that flapped within the hour (first-seen survived, already notified) does not.
      const flapped = !priorStuck.has(it.key) && this.store.wasNotified(it.key) && (prevSeen.get(it.key) ?? now) < now
      if (flapped) continue
      this.store.markNotified(it.key)
      out.push(it)
    }
    return out
  }

  private async creator(t: StuckTask): Promise<string | null> {
    if (!this.creatorOf) return null
    const k = `${t.board}\u0000${t.id}`
    if (this.creators.has(k)) return this.creators.get(k) ?? null
    try {
      const c = await this.creatorOf(t.board, t.id)
      this.creators.set(k, c)
      if (this.creators.size > MAX_CREATORS) this.creators.delete(this.creators.keys().next().value!)
      return c
    } catch {
      return null
    }
  }
}
