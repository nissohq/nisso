import { EventEmitter } from 'node:events'
import type { InboxItem } from '../shared/inbox'
import type { AuthState, FeedHealth } from '../shared/ipc'
import type { ChatSocketLike } from './chat/service'
import { feedHealth, FEED_DOWN_AFTER_MS } from './feed-health'
import type { EngineHttp } from './engine-api/http'
import type { KanbanEvent } from './inbox/kanban-feed'
import type { InboxStore, TaskLookup } from './inbox/store'
import { planNotifications, type PlannedNotification } from './notify-policy'

const BASE = '/api/plugins/kanban'
const SEED_COLUMNS = new Set(['review', 'blocked'])
/** Seed / first board-list retry backoff (per board); the last value repeats. */
export const SEED_RETRY_MS = [5_000, 10_000, 30_000, 60_000]
/** Board list refresh: new boards are seeded and added, archived/vanished ones removed, open items reconciled. */
export const BOARD_REFRESH_MS = 5 * 60_000

/** The parts of KanbanFeed the wiring uses. Emits 'events'(board, events, cursor) and 'status'('live' | 'reconnecting'). */
export interface FeedLike extends EventEmitter {
  start(): Promise<void>
  stop(): void
  addBoard(slug: string): void
  removeBoard(slug: string): void
}

/** The parts of CronPoller the wiring uses. Emits 'items'(items) after every poll with new items. */
export interface PollerLike extends EventEmitter {
  pollOnce(): Promise<InboxItem[]>
  start(): void
  stop(): void
}

/** The parts of ChatSocket the wiring uses (start/stop); the rest belongs to the chat service. */
export interface ChatSocketHandle extends ChatSocketLike {
  start(): Promise<void>
  stop(): void
}

/** The parts of ChatService the wiring uses. */
export interface ChatLike {
  /** Must subscribe to the socket synchronously: the wiring starts it right after. */
  attach(socket: ChatSocketLike, notify: (items: InboxItem[], seen: boolean) => void): void
  detach(): void
}

export interface WiringDeps {
  auth: EventEmitter & { state: AuthState; forceRefresh(): Promise<void> }
  http: Pick<EngineHttp, 'get' | 'send'>
  store: Pick<
    InboxStore,
    'cursor' | 'seedOpen' | 'apply' | 'reconcileBoard' | 'resolveBoard' | 'openKanbanBoards' | 'kanbanBoards' | 'releaseHeld' | 'settleReleased' | 'postponeReleased'
  >
  createFeed(getCursor: (board: string) => number | undefined, onAuthRejected: () => Promise<void>): FeedLike
  createPoller(): PollerLike
  /** Kanban diagnostics -> `stuck` items; same lifecycle and notify path as the cron poller. */
  createStuckPoller?(): PollerLike
  /** Skill ledger watcher (new skills learned by a bot -> info items); same lifecycle and notify path as the stuck poller. */
  createSkillWatcher?(): PollerLike
  /** Snooze expiry and reminders; started and stopped with the feed. `release` goes first in each tick. */
  createTimers?(release: () => Promise<void>): { start(): void; stop(): void }
  /** Opens the conversations that have a task's report waiting; started and stopped with the feed. */
  createReportWaker?(): { start(): void; stop(): void; pollOnce(): Promise<void> }
  /** Called per batch of genuinely new items (never seeded ones), already burst-collapsed. */
  notify(notifications: PlannedNotification[]): void
  /** Chat socket per signed-in run (optional: tests and fallback can leave it out). */
  createChatSocket?(onAuthRejected: () => Promise<void>): ChatSocketHandle
  chat?: ChatLike
  /** Feed health changes (undefined while not running). */
  onFeedHealth?(h: FeedHealth | undefined): void
  now?: () => number
}

interface BoardTask { id: string; title?: string | null; assignee?: string | null; status?: string; block_kind?: string | null }
interface BoardSnapshot { columns?: { name: string; tasks?: BoardTask[] }[]; latest_event_id?: number }

/**
 * Runs the kanban feed + cron poller while signed in. Each board is seeded on its own (with
 * backoff) and joins the feed as soon as its seed succeeds, so one bad board never blocks the
 * others. The board list is refreshed every 5 minutes. Electron-free so it can be unit-tested.
 */
export function wireBackground(d: WiringDeps): {
  stop(): void
  settled(): Promise<void>
  /** Subscribes to every feed batch (board, events); the single feed is shared. Returns unsubscribe. */
  onFeedEvents(cb: (board: string, events: KanbanEvent[]) => void): () => void
  feedHealth(): FeedHealth | undefined
  /** True when the store is fresh: running, board list loaded, no board seeding, feed live, first cron and stuck poll done (since start or the last refresh()). */
  ready(): boolean
  /** After a wake: poll cron and stuck again and re-list the boards; ready() is false until those are done. */
  refresh(): Promise<void>
  /** The app has made a board: it is watched from now on, not from the next refresh of the list. */
  boardMade(): void
} {
  const now = d.now ?? Date.now
  const feedEvents = new EventEmitter()
  let gen = 0
  let running = false
  let disposed = false
  let feed: FeedLike | null = null
  let poller: PollerLike | null = null
  let stuckPoller: PollerLike | null = null
  let skillWatcher: PollerLike | null = null
  let timers: { start(): void; stop(): void } | null = null
  let reportWaker: ReturnType<NonNullable<WiringDeps['createReportWaker']>> | null = null
  let chatSocket: ChatSocketHandle | null = null
  let refreshTimer: ReturnType<typeof setInterval> | null = null
  // In-flight background work (startup, seeding, refreshes), for settled().
  const tasks = new Set<Promise<unknown>>()
  // Event batches are applied strictly in order (the store's cursor/seen logic assumes that).
  let chain: Promise<void> = Promise.resolve()
  let refreshing: Promise<void> | null = null

  // Per-run board state: 'seeding' (retrying its seed) or 'added' (in the feed).
  let boards = new Map<string, 'seeding' | 'added'>()
  let listLoaded = false
  let feedLive = true
  // Fresh-data gate for the morning summary: the first cron and stuck poll of this run (or of the last refresh()) are done.
  let cronPolled = false
  let stuckPolled = false

  const track = <T>(p: Promise<T>): Promise<T> => {
    tasks.add(p)
    void p.finally(() => tasks.delete(p)).catch(() => {})
    return p
  }

  // ---- health ----
  let health: FeedHealth | undefined
  let notLiveSince: number | null = null
  let healthTimer: ReturnType<typeof setTimeout> | null = null
  function setHealth(h: FeedHealth | undefined): void {
    if (h === health) return
    health = h
    try {
      d.onFeedHealth?.(h)
    } catch (e) {
      console.error('[background] feed health consumer threw', e)
    }
  }
  function recomputeHealth(): void {
    if (healthTimer) clearTimeout(healthTimer)
    healthTimer = null
    if (!running) {
      notLiveSince = null
      setHealth(undefined)
      return
    }
    const pending = !listLoaded || [...boards.values()].includes('seeding')
    const ok = !pending && feedLive
    if (ok) notLiveSince = null
    else if (notLiveSince === null) notLiveSince = now()
    const notLiveForMs = notLiveSince === null ? 0 : now() - notLiveSince
    const h = feedHealth({ pending, feedLive, notLiveForMs })
    setHealth(h)
    if (h === 'connecting') healthTimer = setTimeout(recomputeHealth, FEED_DOWN_AFTER_MS - notLiveForMs)
  }

  const onAuthRejected = (): Promise<void> => {
    if (!refreshing) {
      refreshing = d.auth
        .forceRefresh()
        .catch(() => {})
        .finally(() => {
          refreshing = null
        })
    }
    return refreshing
  }

  const lookup: TaskLookup = async (board, taskId) => {
    const r = await d.http.get<{ task?: { title?: string | null; assignee?: string | null; created_by?: string | null } }>(
      `${BASE}/tasks/${encodeURIComponent(taskId)}`,
      { board }
    )
    return { title: r?.task?.title || taskId, assignee: r?.task?.assignee ?? null, createdBy: r?.task?.created_by ?? null }
  }

  const notify = (items: InboxItem[], request?: PlannedNotification['request']) => {
    const plans = planNotifications(items).map((p) => (request ? { ...p, request } : p))
    if (!plans.length) return
    try {
      d.notify(plans)
    } catch (e) {
      console.error('[background] notify failed', e)
    }
  }

  /** The questions that no bot answered in time: the engine is told that the owner has them, then they notify like new items. */
  async function releaseQuestions(myGen: number): Promise<void> {
    if (myGen !== gen) return
    const asked = await Promise.all(
      d.store.releaseHeld().map(async (item) => {
        const r = await d.http
          .send<{ ok?: boolean } | undefined>('POST', `${BASE}/nisso/question/with-owner`, undefined, { board: item.board, task_id: item.taskId })
          .catch((e) => {
            // The owner gets the question all the same; an older engine does not know the address.
            console.warn(`[background] the engine was not told that the owner has the question of ${item.taskId}`, e)
            return undefined
          })
        return { item, answered: r?.ok === false }
      })
    )
    // Signed out meanwhile: nobody would be notified now, so the next start does it again.
    if (myGen !== gen) for (const { item } of asked) d.store.postponeReleased(item)
    // Settled only here, right before the notification: a stop while one of them is slow loses none.
    else notify(asked.map(({ item, answered }) => d.store.settleReleased(item, answered)).filter((i) => i !== null))
  }

  // Pending backoff sleeps: halt() cancels them (resolving false) so nothing hangs.
  const sleeps = new Set<{ timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void }>()
  function sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const entry = {
        timer: setTimeout(() => {
          sleeps.delete(entry)
          resolve(true)
        }, ms),
        resolve
      }
      sleeps.add(entry)
    })
  }
  const backoff = (attempt: number) => SEED_RETRY_MS[Math.min(attempt, SEED_RETRY_MS.length - 1)]

  const fetchBoard = (slug: string) => d.http.get<BoardSnapshot>(`${BASE}/board`, { board: slug })

  /**
   * Seeds one board until it succeeds (backoff 5s, 10s, 30s, 60s, then 60s), then adds it to the
   * feed. The feed must not watch a board before its seed, or feed events and the snapshot race on the cursor.
   */
  async function seedBoard(slug: string, myGen: number): Promise<void> {
    const alive = () => myGen === gen && boards.get(slug) === 'seeding'
    for (let attempt = 0; ; attempt++) {
      if (!alive()) return
      try {
        const board = await fetchBoard(slug)
        if (!alive()) return
        if (typeof board?.latest_event_id !== 'number') throw new Error(`board ${slug}: no latest_event_id`)
        const open = (board.columns ?? [])
          .filter((c) => SEED_COLUMNS.has(c.name))
          .flatMap((c) =>
            (c.tasks ?? []).map((t) => ({ id: t.id, title: t.title || t.id, assignee: t.assignee ?? null, status: c.name, blockKind: t.block_kind ?? null }))
          )
        d.store.seedOpen(slug, open)
        // Record the board's cursor: the feed resumes right after the seeded snapshot.
        await d.store.apply(slug, [], board.latest_event_id, lookup)
        if (!alive()) return
        boards.set(slug, 'added')
        feed?.addBoard(slug)
        recomputeHealth()
        return
      } catch (e) {
        console.warn(`[background] seeding board ${slug} failed (attempt ${attempt + 1}); retrying`, e)
      }
      if (!(await sleep(backoff(attempt)))) return
    }
  }

  /** Drops open approval/blocked items whose task left review/blocked (missed events). */
  async function reconcile(slug: string, myGen: number): Promise<void> {
    try {
      const board = await fetchBoard(slug)
      if (myGen !== gen || typeof board?.latest_event_id !== 'number') return
      const statuses: Record<string, string> = {}
      const blockKinds: Record<string, string | null> = {}
      for (const c of board.columns ?? [])
        for (const t of c.tasks ?? [])
          if (t?.id) {
            statuses[t.id] = c.name
            if (c.name === 'blocked') blockKinds[t.id] = t.block_kind ?? null
          }
      d.store.reconcileBoard(slug, statuses, board.latest_event_id, blockKinds)
    } catch (e) {
      console.warn(`[background] reconciling board ${slug} failed`, e)
    }
  }

  /** One board-list pass. Throws if the list itself cannot be fetched. */
  async function refreshBoards(myGen: number): Promise<void> {
    const r = await d.http.get<{ boards?: { slug: string; archived?: boolean }[] }>(`${BASE}/boards`)
    if (myGen !== gen) return
    const list = Array.isArray(r?.boards) ? r.boards : []
    const active = new Set(list.filter((b) => b?.slug && !b.archived).map((b) => b.slug))
    listLoaded = true
    // Archived or vanished: stop watching and drop their items.
    for (const slug of [...boards.keys()]) {
      if (active.has(slug)) continue
      boards.delete(slug)
      feed?.removeBoard(slug)
      d.store.resolveBoard(slug)
    }
    for (const slug of d.store.kanbanBoards()) if (!active.has(slug)) d.store.resolveBoard(slug)
    const toReconcile = d.store.openKanbanBoards().filter((s) => boards.get(s) === 'added')
    for (const slug of active) {
      if (boards.has(slug)) continue
      if (d.store.cursor(slug) !== undefined) {
        boards.set(slug, 'added')
        feed?.addBoard(slug)
        // Its items may be stale from while the app was not running.
        if (d.store.openKanbanBoards().includes(slug)) toReconcile.push(slug)
      } else {
        boards.set(slug, 'seeding')
        void track(seedBoard(slug, myGen))
      }
    }
    recomputeHealth()
    await Promise.all(toReconcile.map((slug) => reconcile(slug, myGen)))
  }

  function start(): void {
    if (running || disposed) return
    running = true
    const myGen = ++gen
    boards = new Map()
    listLoaded = false
    feedLive = true
    recomputeHealth()
    // Cron is independent of kanban: start right away.
    const p = d.createPoller()
    p.on('items', (items: InboxItem[]) => {
      if (myGen === gen) notify(items)
    })
    poller = p
    cronPolled = false
    stuckPolled = !d.createStuckPoller
    void p.pollOnce().catch(() => {}).finally(() => {
      if (myGen === gen) cronPolled = true
    })
    p.start()
    if (d.createStuckPoller) {
      const sp = d.createStuckPoller()
      sp.on('items', (items: InboxItem[]) => {
        if (myGen === gen) notify(items)
      })
      stuckPoller = sp
      // start() polls right away; pollOnce() joins that poll.
      sp.start()
      void sp.pollOnce().catch(() => {}).finally(() => {
        if (myGen === gen) stuckPolled = true
      })
    }
    if (d.createSkillWatcher) {
      const sw = d.createSkillWatcher()
      sw.on('items', (items: InboxItem[]) => {
        if (myGen === gen) notify(items)
      })
      skillWatcher = sw
      sw.start()
    }
    if (d.createTimers) {
      const t = d.createTimers(() => releaseQuestions(myGen))
      timers = t
      t.start()
    }
    // The feed starts empty; boards join one by one as their seed succeeds.
    const f = d.createFeed((board) => d.store.cursor(board), onAuthRejected)
    f.on('events', (board: string, events: KanbanEvent[], cursor: number) => {
      if (myGen === gen) feedEvents.emit('events', board, events)
      chain = chain
        .then(() => d.store.apply(board, events, cursor, lookup))
        .then((added) => {
          if (myGen === gen) notify(added)
        })
        .catch((e) => console.error('[background] applying kanban events failed', e))
    })
    f.on('status', (s: string) => {
      if (myGen !== gen) return
      feedLive = s === 'live'
      recomputeHealth()
    })
    feed = f
    void track(f.start().catch((e) => console.warn('[background] feed start failed', e)))
    if (d.createChatSocket && d.chat) {
      // Same lifecycle as the feed. The service subscribes (attach) before start so no frame is lost.
      const cs = d.createChatSocket(onAuthRejected)
      d.chat.attach(cs, (items, seen) => {
        if (myGen === gen) notify(items, seen ? 'seen' : 'unseen')
      })
      chatSocket = cs
      void track(cs.start().catch((e) => console.warn('[background] chat socket start failed', e)))
    }
    if (d.createReportWaker) {
      reportWaker = d.createReportWaker()
      reportWaker.start()
    }
    void track(
      (async () => {
        // First board list: retry with backoff until it loads, then refresh periodically.
        for (let attempt = 0; ; attempt++) {
          if (myGen !== gen) return
          try {
            await refreshBoards(myGen)
            break
          } catch (e) {
            console.warn(`[background] board list attempt ${attempt + 1} failed; retrying`, e)
          }
          if (!(await sleep(backoff(attempt)))) return
        }
        if (myGen !== gen) return
        refreshTimer = setInterval(() => {
          void track(refreshBoards(myGen).catch((e) => console.warn('[background] board list refresh failed', e)))
        }, BOARD_REFRESH_MS)
      })()
    )
  }

  function halt(): void {
    gen++
    running = false
    for (const sl of sleeps) {
      clearTimeout(sl.timer)
      sl.resolve(false)
    }
    sleeps.clear()
    if (refreshTimer) clearInterval(refreshTimer)
    refreshTimer = null
    feed?.stop()
    poller?.stop()
    stuckPoller?.stop()
    skillWatcher?.stop()
    timers?.stop()
    reportWaker?.stop()
    if (chatSocket) {
      chatSocket.stop()
      d.chat?.detach()
    }
    feed = null
    poller = null
    stuckPoller = null
    skillWatcher = null
    timers = null
    reportWaker = null
    chatSocket = null
    boards = new Map()
    recomputeHealth()
  }

  const onState = (s: AuthState) => {
    if (s === 'signed-in') start()
    else if (s === 'signed-out') halt()
  }
  d.auth.on('state', onState)
  if (d.auth.state === 'signed-in') start()

  return {
    onFeedEvents(cb) {
      feedEvents.on('events', cb)
      return () => {
        feedEvents.off('events', cb)
      }
    },
    feedHealth: () => health,
    ready: () => running && listLoaded && cronPolled && stuckPolled && feedLive && ![...boards.values()].includes('seeding'),
    async refresh() {
      if (!running) return
      const myGen = gen
      void reportWaker?.pollOnce()
      cronPolled = false
      stuckPolled = !stuckPoller
      const done = (set: () => void) => () => {
        if (myGen === gen) set()
      }
      await Promise.allSettled([
        poller?.pollOnce().catch(() => {}).finally(done(() => (cronPolled = true))),
        stuckPoller?.pollOnce().catch(() => {}).finally(done(() => (stuckPolled = true))),
        refreshBoards(myGen)
      ])
    },
    boardMade() {
      if (!running) return
      void track(refreshBoards(gen).catch((e) => console.warn('[background] board list refresh failed', e)))
    },
    stop() {
      disposed = true
      d.auth.off('state', onState)
      halt()
    },
    async settled() {
      // Loop until no background task is pending and the apply chain stops changing.
      for (;;) {
        const c = chain
        const pending = [...tasks]
        await Promise.allSettled(pending)
        await c
        await new Promise((r) => setTimeout(r, 0))
        if (c === chain && tasks.size === 0) return
      }
    }
  }
}
