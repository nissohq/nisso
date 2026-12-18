import { OLD_UNASSIGNED_WHO } from '../../shared/legacy-names'
import { EventEmitter } from 'node:events'
import { isTodo, taskOfQuestion, type InboxItem } from '../../shared/inbox'
import type { StateFile } from '../state-file'
import { HUMAN_BLOCK_KINDS, isHumanCreator } from '../../shared/inbox'
import type { KanbanEvent } from './kanban-feed'
import { deriveFromKanban, isMarkedQuestion } from './derive'
import type { QuestionCount } from '../questions/stats'
import { normalizeSignal } from '../../shared/signals'

interface State {
  v: 2
  cursors: Record<string, number>
  cron: Record<string, string>
  items: InboxItem[]
  dismissed: string[]
  seenEventIds: string[]
  /** Items we approved / sent back ourselves: key -> unix s. The echo event is swallowed. */
  selfActed: Record<string, number>
  /** Our own answers per task key (`kanban:<board>:<id>`): what we sent and when (unix s). */
  answered: Record<string, { text: string; at: number }>
  /** First time a stuck task was seen (kept for a while after it vanishes, so flapping keeps its age). `asked`: when the owner's question about it ended. */
  firstSeen: Record<string, { at: number; lastSeen: number; asked?: true }>
  /**
   * Questions that the bot which gave the task can still answer: item key -> the item and when the owner gets it (unix s).
   * `out`: it is among the items already, but the engine and the notification are not done (see `settleReleased`).
   */
  held: Record<string, { item: InboxItem; until: number; out?: true }>
  /** Byte offset read so far in each profile's skills/.curator_ledger.jsonl (skill watcher). */
  ledger: Record<string, number>
  /** Keys we already sent a notification for (max MAX_NOTIFIED). */
  notified: string[]
  /** `brief:<day>` keys: kept apart so a busy item feed cannot evict them from the ring inside the 4 h window. */
  briefDays: string[]
}

export type TaskLookup = (board: string, taskId: string) => Promise<{ title: string; assignee: string | null; createdBy?: string | null }>
/** The task's `created_by`; rejects when it cannot be read. */
export type CreatorLookup = (board: string, taskId: string) => Promise<string | null>

/** How long a question waits for the bot that gave the task before it reaches the owner. */
export const HOLD_S = 900
const MAX_SEEN = 2000
const MAX_CACHE = 500
const MAX_ITEMS = 300
const MAX_NOTIFIED = 200
const MAX_BRIEF_DAYS = 14
const isBriefKey = (key: string) => key.startsWith('brief:')
const CLOSED_KEEP_S = 24 * 3600
const MAX_AGE_S = 7 * 24 * 3600
const EVICT_KINDS = new Set(['assigned', 'edited', 'claimed', 'review_reopened', 'archived'])
/** Open items: never pruned by age. A chat-approval lives until its request is answered or cancelled. */
const KEEP_KINDS = new Set(['approval', 'blocked', 'chat-approval', 'stuck', 'ask', 'project'])
/** Kinds that belong to a kanban task's review/blocked column (reconciled against board snapshots). */
const STUCK_RANK = { warning: 1, error: 2, critical: 3 } as const
const BOARD_KINDS = new Set(['approval', 'blocked'])
/** Echo events of our own PATCH done / PATCH ready. */
const SELF_ECHO_KINDS = new Set(['completed', 'review_reopened', 'blocked'])
const SELF_ACTED_TTL_S = 3600
const ANSWERED_TTL_S = 30 * 24 * 3600
/** Kanban items that only report an outcome; shown for the user's own tasks only. */
const REPORT_KINDS = new Set(['done', 'failed'])
const OPEN_STATUSES = new Set(['review', 'blocked'])

/** Persisted package-12 items carry the old signal shape (tipus/miert/mihez): map it, drop it when unmappable. */
function migrateSignal(i: InboxItem): InboxItem {
  if (!i || i.signal === undefined) return i
  const { signal, ...rest } = i
  const n = normalizeSignal(signal)
  return n ? { ...rest, signal: n } : rest
}

function load(file: StateFile): State {
  const raw = file.read<Partial<State> | null>(null)
  const ok = raw && typeof raw === 'object' && ((raw.v as number) === 1 || raw.v === 2)
  return {
    v: 2,
    cursors: ok && raw.cursors && typeof raw.cursors === 'object' ? raw.cursors : {},
    cron: ok && raw.cron && typeof raw.cron === 'object' ? raw.cron : {},
    items:
      ok && Array.isArray(raw.items)
        ? raw.items
            .filter((i): i is InboxItem => !!i && typeof i === 'object' && typeof (i as InboxItem).key === 'string')
            // Goal proposals of the removed goals feature have nothing left to answer them.
            .filter((i) => (i.kind as string) !== 'goal')
            .map(migrateSignal)
            .map((i) => (i.who === OLD_UNASSIGNED_WHO ? { ...i, who: 'default' } : i))
            .map((i) => (typeof i.firstAt === 'number' ? i : { ...i, firstAt: i.at }))
        : [],
    dismissed: ok && Array.isArray(raw.dismissed) ? raw.dismissed : [],
    seenEventIds: ok && Array.isArray(raw.seenEventIds) ? raw.seenEventIds.filter((x): x is string => typeof x === 'string') : [],
    selfActed:
      ok && raw.selfActed && typeof raw.selfActed === 'object'
        ? Object.fromEntries(Object.entries(raw.selfActed).filter(([, v]) => typeof v === 'number'))
        : {},
    answered:
      ok && raw.answered && typeof raw.answered === 'object'
        ? Object.fromEntries(
            Object.entries(raw.answered).filter(
              ([, v]) => !!v && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'string' && typeof (v as { at?: unknown }).at === 'number'
            )
          )
        : {},
    firstSeen:
      ok && raw.firstSeen && typeof raw.firstSeen === 'object'
        ? Object.fromEntries(
            Object.entries(raw.firstSeen).filter(
              ([, v]) => !!v && typeof v === 'object' && typeof (v as { at?: unknown }).at === 'number' && typeof (v as { lastSeen?: unknown }).lastSeen === 'number'
            )
          )
        : {},
    held:
      ok && raw.held && typeof raw.held === 'object'
        ? Object.fromEntries(
            Object.entries(raw.held).filter(
              ([k, v]) => !!v && typeof v === 'object' && (v as { item?: { key?: unknown } }).item?.key === k && typeof (v as { until?: unknown }).until === 'number'
            )
          )
        : {},
    ledger:
      ok && raw.ledger && typeof raw.ledger === 'object'
        ? Object.fromEntries(Object.entries(raw.ledger).filter(([, v]) => typeof v === 'number' && v >= 0))
        : {},
    notified: ok && Array.isArray(raw.notified) ? raw.notified.filter((x): x is string => typeof x === 'string').slice(-MAX_NOTIFIED) : [],
    briefDays: ok && Array.isArray(raw.briefDays) ? raw.briefDays.filter((x): x is string => typeof x === 'string').slice(-MAX_BRIEF_DAYS) : []
  }
}

export class InboxStore extends EventEmitter {
  private state: State
  private readonly seen: Set<string>
  /** Released in this run and not settled yet. */
  private readonly releasing = new Set<string>()
  /** `stuck:` keys of the tasks that the owner has an open question about. */
  private asked = new Set<string>()
  private readonly lookupCache = new Map<string, Promise<{ title: string; assignee: string | null }>>()

  /** `now` returns unix seconds. `onQuestion`: what became of a bot's question, for the counters. */
  constructor(
    private readonly file: StateFile,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly onQuestion?: (what: QuestionCount) => void
  ) {
    super()
    this.state = load(file)
    this.pruneAnswered()
    this.seen = new Set(this.state.seenEventIds)
    this.trackQuestions()
  }

  items(): InboxItem[] {
    const hidden = new Set(this.state.dismissed)
    return this.state.items.filter((i) => !hidden.has(i.key)).sort((a, b) => b.at - a.at)
  }

  cursor(board: string): number | undefined {
    return this.state.cursors[board]
  }

  ledgerCursor(profile: string): number | undefined {
    return this.state.ledger[profile]
  }

  setLedgerCursor(profile: string, offset: number): void {
    if (this.state.ledger[profile] === offset) return
    this.state.ledger[profile] = offset
    this.persist()
  }

  cronCursor(jobId: string): string | undefined {
    return this.state.cron[jobId]
  }

  setCronCursor(jobId: string, runId: string): void {
    this.state.cron[jobId] = runId
    this.persist()
  }

  /** Returns true if the item is new (not present before, or re-surfaced). */
  upsertCron(item: InboxItem): boolean {
    const isNew = this.putItem(item)
    this.persist()
    this.emit('changed')
    return isNew
  }

  /** Items owned by another subsystem (chat approvals). Same new-item semantics as upsertCron. */
  upsertExternal(item: InboxItem): boolean {
    const isNew = this.putItem(item)
    this.persist()
    this.emit('changed')
    return isNew
  }

  /** Hide a to-do until `until` (unix s) or until its next real change (`'activity'`). */
  snooze(key: string, until: number | 'activity'): void {
    this.patchItem(key, (i) => ({ ...i, snoozedUntil: until }))
  }

  unsnooze(key: string): void {
    this.patchItem(key, (i) => {
      const { snoozedUntil: _s, ...rest } = i
      // The "it is back" notification counts as the reminder: no second one.
      return { ...rest, remindedAt: this.now() }
    })
  }

  /** The to-do path out of the list without an answer: kept 24 h as "done today", then pruned. */
  close(key: string, reason: 'answered' | 'no-answer' | 'expired' | 'released'): void {
    this.patchItem(key, (i) => {
      const { snoozedUntil: _s, ...rest } = i
      return { ...rest, closed: { at: this.now(), reason } }
    })
  }

  markReminded(key: string): void {
    this.patchItem(key, (i) => ({ ...i, remindedAt: this.now() }))
  }

  /**
   * Full snapshot of stuck items (`stuck:*` keys): upserts them, removes stuck items absent from it.
   * Snooze, close, reminder and age of an existing item survive. Returns the items not present before.
   */
  upsertStuck(items: InboxItem[]): InboxItem[] {
    const incoming = new Map(items.map((i) => [i.key, i]))
    const added: InboxItem[] = []
    let changed = false
    const kept: InboxItem[] = []
    for (const old of this.state.items) {
      if (old.kind !== 'stuck') {
        kept.push(old)
        continue
      }
      const next = incoming.get(old.key)
      if (!next) {
        changed = true
        continue
      }
      incoming.delete(old.key)
      // `at` is the poll's last_seen_at; keep the old one so an unchanged item does not rewrite the file every poll.
      const merged: InboxItem = { ...next, at: old.at, firstAt: old.firstAt ?? old.at, snoozedUntil: old.snoozedUntil, remindedAt: old.remindedAt, closed: old.closed }
      for (const k of ['snoozedUntil', 'remindedAt', 'closed'] as const) if (merged[k] === undefined) delete merged[k]
      // A real change (higher severity, other kind) lifts a snooze and counts as new; a closed item stays closed
      // until the server drops it and it reappears.
      if (!old.closed && next.stuck && old.stuck && (STUCK_RANK[next.stuck.severity] > STUCK_RANK[old.stuck.severity] || next.stuck.kind !== old.stuck.kind)) {
        delete merged.snoozedUntil
        merged.at = next.at
        added.push(merged)
      }
      if (JSON.stringify(merged) !== JSON.stringify(old)) changed = true
      kept.push(merged)
    }
    for (const next of incoming.values()) {
      const fresh = { ...next, firstAt: next.firstAt ?? next.at }
      kept.push(fresh)
      added.push(fresh)
      changed = true
    }
    this.state.items = kept
    const present = new Set(kept.map((i) => i.key))
    this.state.dismissed = this.state.dismissed.filter((k) => !k.startsWith('stuck:') || present.has(k))
    this.persist()
    if (changed) this.emit('changed')
    return added
  }

  /** Records the first sighting of `key` (persisted) and returns it; later calls refresh `lastSeen` only. */
  firstSeenAt(key: string, nowS: number): number {
    const e = this.state.firstSeen[key]
    if (e) e.lastSeen = nowS
    else this.state.firstSeen[key] = { at: nowS, lastSeen: nowS }
    this.persist()
    return this.state.firstSeen[key].at
  }

  /** Batch form of `firstSeenAt`: one persist for all keys (the stuck poller calls it once per poll). */
  firstSeenMany(keys: string[], nowS: number): Map<string, number> {
    const out = new Map<string, number>()
    for (const key of keys) {
      const e = this.state.firstSeen[key]
      if (e) e.lastSeen = nowS
      else this.state.firstSeen[key] = { at: nowS, lastSeen: nowS }
      out.set(key, this.state.firstSeen[key].at)
    }
    if (keys.length) this.persist()
    return out
  }

  /** When the last question to the owner about a stuck item's task ended; undefined when there was none, or long ago. */
  lastAskedAt(key: string): number | undefined {
    const e = Object.hasOwn(this.state.firstSeen, key) ? this.state.firstSeen[key] : undefined
    return e?.asked ? e.at : undefined
  }

  /** Drops first-seen entries not seen for `maxIdleS` seconds. */
  forgetFirstSeen(maxIdleS: number): void {
    const cutoff = this.now() - maxIdleS
    let changed = false
    for (const [k, e] of Object.entries(this.state.firstSeen)) {
      if (e.lastSeen < cutoff) {
        delete this.state.firstSeen[k]
        changed = true
      }
    }
    if (changed) this.persist()
  }

  isDismissed(key: string): boolean {
    return this.state.dismissed.includes(key)
  }

  wasNotified(key: string): boolean {
    return (isBriefKey(key) ? this.state.briefDays : this.state.notified).includes(key)
  }

  markNotified(key: string): void {
    if (isBriefKey(key)) {
      if (this.state.briefDays.includes(key)) return
      this.state.briefDays.push(key)
      if (this.state.briefDays.length > MAX_BRIEF_DAYS) this.state.briefDays.splice(0, this.state.briefDays.length - MAX_BRIEF_DAYS)
      this.persist()
      return
    }
    if (this.state.notified.includes(key)) return
    this.state.notified.push(key)
    if (this.state.notified.length > MAX_NOTIFIED) this.state.notified.splice(0, this.state.notified.length - MAX_NOTIFIED)
    this.persist()
  }

  private patchItem(key: string, f: (i: InboxItem) => InboxItem): void {
    const idx = this.state.items.findIndex((i) => i.key === key)
    if (idx < 0) return
    this.state.items[idx] = f(this.state.items[idx])
    this.persist()
    this.emit('changed')
  }

  dismiss(key: string): void {
    if (!this.state.dismissed.includes(key)) this.state.dismissed.push(key)
    this.persist()
    this.emit('changed')
  }

  resolve(key: string): void {
    this.removeKey(key)
    this.persist()
    this.emit('changed')
  }

  /**
   * We are about to change this task ourselves (approve: PATCH done, requestChanges: PATCH ready).
   * The next `completed` / `review_reopened` event for it is our own echo: no item, no notification.
   */
  markSelfActed(key: string): void {
    this.state.selfActed[key] = this.now()
    this.persist()
  }

  clearSelfActed(key: string): void {
    if (!(key in this.state.selfActed)) return
    delete this.state.selfActed[key]
    this.persist()
  }

  /** The user answered this task (`kanban:<board>:<id>`): its next ask carries `reply`. */
  markAnswered(taskKey: string, text: string): void {
    this.state.answered[taskKey] = { text, at: this.now() }
    this.persist()
  }

  /** The task's question waits for the bot that gave the task; the owner does not see it yet. */
  isHeld(key: string): boolean {
    return Object.hasOwn(this.state.held, key) && !this.state.held[key].out
  }

  /**
   * What the task has been blocked with since `at` (unix s): a question that is still held, or an open card of it. Null when
   * it is blocked with nothing newer. One asked about before `at`, also when its event came later, has the time of its event.
   */
  blockedSince(board: string, taskId: string, at: number): InboxItem | null {
    const key = `kanban:${board}:${taskId}`
    const item = this.isHeld(key) ? this.state.held[key].item : this.items().find((i) => i.key === key && i.kind === 'blocked' && !i.closed)
    // Without an event it was made from a snapshot of the board, which does not say when the task was blocked.
    return item && item.sourceEventId !== undefined && item.at > at ? item : null
  }

  /**
   * Forgets a question that is held, or whose release is not settled yet: then its item goes as well. Returns false when
   * there was neither; a question that the owner has stays.
   */
  dropHeld(key: string): boolean {
    const releasing = this.state.held[key]?.out
    if (!this.unhold(key)) return false
    this.releasing.delete(key)
    const gone = !!releasing && this.removeKey(key, true)
    this.persist()
    if (gone) this.emit('changed')
    return true
  }

  /**
   * Puts the questions that nobody answered in time among the items, and returns them. Each one needs a `settleReleased`:
   * without it (the app stopped in between) the next start returns the question again, as after a `postponeReleased`.
   */
  releaseHeld(): InboxItem[] {
    const now = this.now()
    const due = Object.values(this.state.held).filter((h) => h.until <= now && !this.releasing.has(h.item.key))
    if (!due.length) return []
    const released: InboxItem[] = []
    for (const h of due) {
      const { key } = h.item
      if (h.out && !this.shows(h.item)) {
        // The owner dealt with it before the app stopped.
        this.unhold(key)
        continue
      }
      if (!h.out) this.putItem(h.item)
      // The reminder counts from when the owner gets it: it may have been asked long ago, while the app was closed.
      this.state.items = this.state.items.map((i) => (i.key === key ? { ...i, firstAt: now } : i))
      this.state.held[key] = { ...h, out: true }
      this.releasing.add(key)
      released.push(h.item)
    }
    this.persist()
    this.emit('changed')
    return released
  }

  /**
   * The engine was asked about a released question. `answered`: it has no open question there any more, so the item goes
   * again; the event of the answer has not arrived yet. Returns the item when the owner is to be notified of it.
   */
  settleReleased(item: InboxItem, answered: boolean): InboxItem | null {
    // One that `dropHeld` ended meanwhile is counted by whoever dropped it.
    if (this.releasing.delete(item.key)) this.report(answered ? 'answeredByBot' : 'timedOut')
    // The task may have moved on meanwhile: then the item is gone, or another one that its own event handled.
    const shows = this.shows(item)
    const h = this.state.held[item.key]
    if (h?.out && h.item.sourceEventId === item.sourceEventId) this.unhold(item.key)
    if (answered && shows) this.removeKey(item.key)
    this.persist()
    if (answered && shows) this.emit('changed')
    return shows && !answered ? item : null
  }

  /** The release could not be finished in this run: the next `releaseHeld` returns the question again. */
  postponeReleased(item: InboxItem): void {
    this.releasing.delete(item.key)
  }

  /** This very item is open in front of the owner. */
  private shows(item: InboxItem): boolean {
    return this.items().some((i) => i.key === item.key && i.sourceEventId === item.sourceEventId && !i.closed)
  }

  /** Kanban boards that have any item, or a held question. */
  kanbanBoards(): string[] {
    const out = new Set<string>()
    for (const i of this.state.items) if (i.board && i.key.startsWith('kanban:')) out.add(i.board)
    for (const { item } of Object.values(this.state.held)) if (item.board) out.add(item.board)
    return [...out]
  }

  /** Kanban boards that have open approval/blocked items, or a held question. */
  openKanbanBoards(): string[] {
    const out = new Set<string>()
    for (const i of this.state.items) if (BOARD_KINDS.has(i.kind) && i.board) out.add(i.board)
    for (const { item } of Object.values(this.state.held)) if (item.board) out.add(item.board)
    return [...out]
  }

  /**
   * Resolves open approval/blocked items of `board` whose task is no longer in review/blocked
   * according to a board snapshot (`statuses`: task id -> column). Items from events newer than
   * the snapshot (`latestEventId`) are left alone. Held questions go the same way.
   */
  reconcileBoard(board: string, statuses: Record<string, string>, latestEventId: number, blockKinds?: Record<string, string | null>): void {
    const before = this.state.items.length
    const stays = (i: InboxItem): boolean => {
      if (i.board !== board || !BOARD_KINDS.has(i.kind) || !i.taskId) return true
      if (i.sourceEventId !== undefined && i.sourceEventId > latestEventId) return true
      // Closed items stay until the 24 h prune ("Done today"); our own answer is what moved the task out of the column.
      if (i.closed) return true
      const status = Object.hasOwn(statuses, i.taskId) ? statuses[i.taskId] : ''
      // The question over the limit waits for the owner in triage.
      if (!OPEN_STATUSES.has(status) && !(i.question && status === 'triage')) return false
      // A blocked task that does not wait for a human (gate, dependency) is not a to-do. A question may have no kind.
      if (i.kind === 'blocked' && !i.question && blockKinds && Object.hasOwn(blockKinds, i.taskId)) return HUMAN_BLOCK_KINDS.has(blockKinds[i.taskId] ?? '')
      return true
    }
    this.state.items = this.state.items.filter(stays)
    let dropped = false
    for (const { item } of Object.values(this.state.held)) if (!stays(item)) dropped = this.unhold(item.key) || dropped
    // Legacy blocked items (persisted before blockKind existed) learn their kind from the snapshot.
    let backfilled = false
    if (blockKinds) {
      this.state.items = this.state.items.map((i) => {
        const k = i.board === board && i.kind === 'blocked' && !i.blockKind && i.taskId ? blockKinds[i.taskId] : null
        if (!k || !HUMAN_BLOCK_KINDS.has(k)) return i
        backfilled = true
        return { ...i, blockKind: k }
      })
    }
    if (backfilled || dropped || this.state.items.length !== before) {
      this.persist()
      this.emit('changed')
    }
  }

  /** The board was archived or vanished: drop all of its items. */
  resolveBoard(board: string): void {
    const before = this.state.items.length
    this.state.items = this.state.items.filter((i) => !(i.key.startsWith('kanban:') && i.board === board))
    let dropped = false
    for (const { item } of Object.values(this.state.held)) if (item.board === board) dropped = this.unhold(item.key) || dropped
    if (dropped || this.state.items.length !== before) {
      this.persist()
      this.emit('changed')
    }
  }

  /** First-run seeding of already-open tasks. No notifications. */
  seedOpen(board: string, tasks: Array<{ id: string; title: string; assignee: string | null; status: string; blockKind?: string | null }>): void {
    const now = this.now()
    let changed = false
    for (const t of tasks) {
      const kind = t.status === 'review' ? 'approval' : t.status === 'blocked' ? 'blocked' : null
      if (!kind) continue
      if (kind === 'blocked' && t.blockKind !== undefined && !HUMAN_BLOCK_KINDS.has(t.blockKind ?? '')) continue
      const key = `kanban:${board}:${t.id}`
      if (this.state.items.some((i) => i.key === key) || this.state.dismissed.includes(key) || this.isHeld(key)) continue
      this.state.items.push({ key, kind, title: t.title, who: t.assignee ?? 'default', board, taskId: t.id, at: now, firstAt: now, ...(kind === 'blocked' && t.blockKind ? { blockKind: t.blockKind } : {}) })
      changed = true
    }
    if (changed) {
      this.persist()
      this.emit('changed')
    }
  }

  async apply(board: string, events: KanbanEvent[], cursor: number, lookup: TaskLookup): Promise<InboxItem[]> {
    const added: InboxItem[] = []
    let changed = false
    const startCursor = this.state.cursors[board]
    for (const e of events) {
      const seenKey = `${board}:${e.id}`
      if (this.seen.has(seenKey)) continue
      if (startCursor !== undefined && e.id <= startCursor) continue
      this.markSeen(seenKey)
      if (EVICT_KINDS.has(e.kind)) this.lookupCache.delete(`${board}\u0000${e.task_id}`)
      if (SELF_ECHO_KINDS.has(e.kind) && this.takeSelfActed(`kanban:${board}:${e.task_id}`)) continue
      // Cheap pre-check so irrelevant events never trigger a lookup.
      if (!deriveFromKanban(e, '', null)) continue
      const task = await this.cachedLookup(board, e.task_id, lookup)
      const d = deriveFromKanban(e, task.title, task.assignee)
      if (!d) continue
      if (d.upsert) {
        if (task.createdBy) d.upsert.createdBy = task.createdBy
        // A bot's own sub-task: its result/failure goes back to the bot that asked (the engine notify), not to the user.
        if (REPORT_KINDS.has(d.upsert.kind) && !isHumanCreator(task.createdBy)) {
          changed = this.removeKey(d.upsert.key) || changed
          continue
        }
      }
      if (d.resolveKey) {
        // One that is being released is counted by `settleReleased`.
        if (e.kind === 'unblocked' && Object.hasOwn(this.state.held, d.resolveKey) && !this.releasing.has(d.resolveKey)) this.report('answeredByBot')
        changed = this.removeKey(d.resolveKey, true) || changed
      } else if (d.upsert && isMarkedQuestion(e) && this.absorb(e, !!d.hold)) {
        this.removeKey(d.upsert.key)
        changed = true
      } else if (d.upsert && d.hold) {
        // An older item of the task is out of date now; a new question starts its own wait.
        changed = this.removeKey(d.upsert.key) || changed
        this.state.held[d.upsert.key] = { item: d.upsert, until: this.now() + HOLD_S }
        this.report('asked')
      } else if (d.upsert) {
        if (isMarkedQuestion(e)) this.report('triaged')
        if (d.upsert.kind === 'blocked' && d.upsert.signal?.type === 'ask') {
          const askId = d.upsert.signal.askId
          const absorbed = this.state.items.some((i) => i.kind === 'ask' && !i.closed && i.ask?.askId === askId && i.ask.taskId === e.task_id && (!i.ask.board || i.ask.board === board))
          if (absorbed) continue
          delete d.upsert.signal
        }
        if (this.putItem(d.upsert)) added.push(d.upsert)
        changed = true
      }
    }
    const prev = this.state.cursors[board]
    if (prev === undefined || cursor > prev) this.state.cursors[board] = cursor
    this.persist()
    if (changed) this.emit('changed')
    // The same batch may have held a question of a task that it had an item of before.
    return added.filter((i) => !this.isHeld(i.key))
  }

  /**
   * A bot passed the question on before its event came (the feed was behind): the owner has it already. A block newer than
   * what the owner was asked is another question.
   */
  private absorb(e: KanbanEvent, hold: boolean): boolean {
    const i = this.state.items.findIndex(
      ({ ask, at, closed }) => !!ask?.expectsAnswer && !closed && ask.taskId === e.task_id && ask.board === e.board && at >= e.created_at
    )
    if (i < 0) return false
    this.report(hold ? 'asked' : 'triaged')
    // Without the mark it was not known yet that a question was passed on.
    if (hold && !this.state.items[i].question) this.report('passedOn')
    const item = this.state.items[i]
    this.state.items[i] = { ...item, question: true, ...(!hold && item.ask ? { ask: { ...item.ask, triage: true } } : {}) }
    return true
  }

  /**
   * One-off cleanup: open done/failed kanban items of tasks a bot created (from before that rule existed).
   * An item whose creator cannot be read is kept. Returns the number removed.
   */
  async purgeBotTasks(creatorOf: CreatorLookup): Promise<number> {
    const candidates = this.state.items.filter((i) => !i.closed && REPORT_KINDS.has(i.kind) && i.key.startsWith('kanban:') && i.board && i.taskId)
    const drop = new Set<string>()
    await Promise.all(
      candidates.map(async (i) => {
        const c = i.createdBy !== undefined ? i.createdBy : await creatorOf(i.board!, i.taskId!).catch(() => undefined)
        if (c !== undefined && !isHumanCreator(c)) drop.add(i.key)
      })
    )
    if (!drop.size) return 0
    this.state.items = this.state.items.filter((i) => !drop.has(i.key))
    this.state.dismissed = this.state.dismissed.filter((k) => !drop.has(k))
    this.persist()
    this.emit('changed')
    return drop.size
  }

  private cachedLookup(board: string, taskId: string, lookup: TaskLookup): ReturnType<TaskLookup> {
    const k = `${board}\u0000${taskId}`
    let p = this.lookupCache.get(k)
    if (!p) {
      const fresh = lookup(board, taskId)
      p = fresh
      this.lookupCache.set(k, fresh)
      if (this.lookupCache.size > MAX_CACHE) {
        const oldest = this.lookupCache.keys().next().value
        if (oldest !== undefined) this.lookupCache.delete(oldest)
      }
      // Failures are not cached: the next event retries. This event falls back to the raw id.
      return fresh.catch(() => {
        if (this.lookupCache.get(k) === fresh) this.lookupCache.delete(k)
        return { title: taskId, assignee: null }
      })
    }
    return p
  }

  private takeSelfActed(key: string): boolean {
    const at = this.state.selfActed[key]
    if (at === undefined) return false
    delete this.state.selfActed[key]
    return this.now() - at <= SELF_ACTED_TTL_S
  }

  private markSeen(id: string): void {
    this.seen.add(id)
    this.state.seenEventIds.push(id)
    if (this.state.seenEventIds.length > MAX_SEEN) {
      const drop = this.state.seenEventIds.splice(0, this.state.seenEventIds.length - MAX_SEEN)
      for (const d of drop) this.seen.delete(d)
    }
  }

  /**
   * Insert/replace. New = absent before, dismissed (re-surfaced), kind changed, or a real change
   * (other event / summary) on a snoozed or closed item (which brings it back). `firstAt` never moves
   * on an update of the same kind.
   */
  private putItem(input: InboxItem): boolean {
    this.unhold(input.key)
    const item = this.withReply(input)
    const idx = this.state.items.findIndex((i) => i.key === item.key)
    const wasDismissed = this.state.dismissed.includes(item.key)
    const old = idx >= 0 ? this.state.items[idx] : undefined
    const kindChanged = !!old && old.kind !== item.kind
    // An item turning escalated (failed cron, 2 runs in a row) is a real change: it surfaces again and notifies.
    const escalating = !!old && !!item.escalated && !old.escalated
    const changed = !!old && (kindChanged || escalating || old.sourceEventId !== item.sourceEventId || old.summary !== item.summary)
    const comesBack = !!old && changed && (old.snoozedUntil !== undefined || !!old.closed)
    const isNew = !old || wasDismissed || kindChanged || comesBack || escalating
    const next: InboxItem = { ...item, firstAt: old && !kindChanged ? (old.firstAt ?? old.at) : item.at }
    delete next.snoozedUntil
    delete next.remindedAt
    delete next.closed
    if (old && !kindChanged) {
      if (!comesBack) {
        if (old.snoozedUntil !== undefined) next.snoozedUntil = old.snoozedUntil
        if (old.closed) next.closed = old.closed
      }
      if (!changed && old.remindedAt !== undefined) next.remindedAt = old.remindedAt
    }
    if (old) this.state.items[idx] = next
    else this.state.items.push(next)
    if (wasDismissed) this.state.dismissed = this.state.dismissed.filter((k) => k !== item.key)
    return isNew
  }

  /** Kanban item newer than our last answer for its task: attach that answer as `reply`. */
  private withReply(item: InboxItem): InboxItem {
    if (!item.key.startsWith('kanban:')) return item
    const a = this.state.answered[item.key.split(':').slice(0, 3).join(':')]
    if (!a || item.at < a.at) {
      if (!item.reply) return item
      const { reply: _drop, ...rest } = item
      return rest
    }
    return { ...item, reply: { previous: a.text, at: a.at } }
  }

  /** Returns whether a question was held there, or its release not settled. */
  private unhold(key: string): boolean {
    if (!Object.hasOwn(this.state.held, key)) return false
    delete this.state.held[key]
    return true
  }

  /** A counter never costs an event. */
  private report(what: QuestionCount): void {
    try {
      this.onQuestion?.(what)
    } catch (e) {
      console.error('[inbox] counting a question failed', e)
    }
  }

  private removeKey(key: string, keepClosed = false): boolean {
    this.unhold(key)
    if (keepClosed && this.state.items.some((i) => i.key === key && i.closed)) return false
    const before = this.state.items.length
    this.state.items = this.state.items.filter((i) => i.key !== key)
    const dBefore = this.state.dismissed.length
    this.state.dismissed = this.state.dismissed.filter((k) => k !== key)
    return before !== this.state.items.length || dBefore !== this.state.dismissed.length
  }

  private pruneAnswered(): void {
    const cutoff = this.now() - ANSWERED_TTL_S
    for (const [k, a] of Object.entries(this.state.answered)) if (a.at < cutoff) delete this.state.answered[k]
  }

  private prune(): void {
    const selfCutoff = this.now() - SELF_ACTED_TTL_S
    for (const [k, at] of Object.entries(this.state.selfActed)) if (at < selfCutoff) delete this.state.selfActed[k]
    this.pruneAnswered()
    const cutoff = this.now() - MAX_AGE_S
    const closedCutoff = this.now() - CLOSED_KEEP_S
    let items = this.state.items.filter((i) => (i.closed ? i.closed.at >= closedCutoff : KEEP_KINDS.has(i.kind) || isTodo(i) || i.at >= cutoff))
    if (items.length > MAX_ITEMS) {
      const drop = new Set<InboxItem>()
      const byAge = (a: InboxItem, b: InboxItem) => a.at - b.at
      // Never what waits for the owner: dropping it would close it without a word to the bot.
      const spare = items.filter((i) => !isTodo(i))
      const keeps = (i: InboxItem) => !i.closed && KEEP_KINDS.has(i.kind)
      const order = [...spare.filter((i) => !keeps(i)).sort(byAge), ...spare.filter(keeps).sort(byAge)]
      for (const i of order.slice(0, items.length - MAX_ITEMS)) drop.add(i)
      items = items.filter((i) => !drop.has(i))
    }
    this.state.items = items
    const present = new Set(items.map((i) => i.key))
    this.state.dismissed = this.state.dismissed.filter((k) => present.has(k))
  }

  /**
   * A task that waits for the owner is not stuck, and the wait does not make it so: its stuck card and what is known of it go
   * when the question opens, and its clock starts when the question ends. Here, as a question ends in many ways.
   */
  private trackQuestions(): void {
    const asked = new Set<string>()
    for (const i of this.state.items) {
      const q = taskOfQuestion(i)
      if (q) asked.add(`stuck:${q.board}:${q.taskId}`)
    }
    const now = this.now()
    for (const key of this.asked) if (!asked.has(key)) this.state.firstSeen[key] = { at: now, lastSeen: now, asked: true }
    for (const key of asked) {
      if (this.asked.has(key)) continue
      delete this.state.firstSeen[key]
      // Stuck again after the question is news.
      this.state.notified = this.state.notified.filter((k) => k !== key)
      this.removeKey(key, true)
    }
    this.asked = asked
  }

  private persist(): void {
    this.prune()
    this.trackQuestions()
    this.file.write(this.state)
  }
}
