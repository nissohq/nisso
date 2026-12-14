import { EventEmitter } from 'node:events'
import type WebSocket from 'ws'
import type { EngineHttp } from '../engine-api/http'
import { openEngineSocket } from '../engine-api/ws'

export interface KanbanEvent {
  id: number
  task_id: string
  run_id: number | null
  kind: string
  payload: Record<string, unknown> | null
  created_at: number
  board: string
}

export interface KanbanFeedOptions {
  backoffMs?: number[]
  /** Called on close code 4401/1008 before reconnecting (e.g. auth.forceRefresh). */
  onAuthRejected?: () => Promise<void>
  /** Ping interval per socket (default 30 s). */
  pingMs?: number
  /** Terminate + reconnect if no pong within this time after a ping (default 10 s). */
  pongTimeoutMs?: number
  /** Backoff attempt counter resets only after the socket stayed open this long, or after a frame (default 10 s). */
  stableMs?: number
  /** Boards to watch from start() on (already seeded). More can be added with addBoard(). */
  boards?: string[]
}

export type FeedStatus = 'live' | 'reconnecting'

const DEFAULT_BACKOFF = [1000, 2000, 5000, 15000, 30000]
const BASE = '/api/plugins/kanban'

interface BoardState {
  slug: string
  ws?: WebSocket
  cursor?: number
  attempt: number
  timer?: ReturnType<typeof setTimeout>
  pingTimer?: ReturnType<typeof setInterval>
  pongTimer?: ReturnType<typeof setTimeout>
  stableTimer?: ReturnType<typeof setTimeout>
  live: boolean
  removed: boolean
}

export class KanbanFeed extends EventEmitter {
  private readonly backoff: number[]
  private readonly states = new Map<string, BoardState>()
  private stopped = false
  private started = false
  private lastStatus?: FeedStatus
  private initial: string[]

  constructor(
    private readonly baseUrl: string,
    private readonly http: EngineHttp,
    private readonly getCursor: (board: string) => number | undefined,
    private readonly opts: KanbanFeedOptions = {}
  ) {
    super()
    this.backoff = opts.backoffMs && opts.backoffMs.length ? opts.backoffMs : DEFAULT_BACKOFF
    this.initial = [...(opts.boards ?? [])]
  }

  /** Connects the initial boards. The board list itself is managed by the caller (addBoard/removeBoard). */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    const initial = this.initial
    this.initial = []
    this.updateStatus()
    for (const slug of initial) this.addBoard(slug)
  }

  stop(): void {
    this.stopped = true
    this.started = false
    for (const s of this.states.values()) this.teardown(s)
    this.states.clear()
  }

  /** Starts watching a board (no-op if already watched). Before start() it is queued. */
  addBoard(slug: string): void {
    if (!this.started) {
      if (!this.initial.includes(slug)) this.initial.push(slug)
      return
    }
    if (this.states.has(slug)) return
    const st: BoardState = { slug, attempt: 0, live: false, removed: false }
    this.states.set(slug, st)
    this.updateStatus()
    void this.connect(st)
  }

  /** Stops watching a board (archived or deleted). */
  removeBoard(slug: string): void {
    this.initial = this.initial.filter((b) => b !== slug)
    const st = this.states.get(slug)
    if (!st) return
    this.states.delete(slug)
    this.teardown(st)
    this.updateStatus()
  }

  boards(): string[] {
    return [...this.states.keys()]
  }

  /** 'live' when every watched board has an open socket (vacuously true with none). */
  status(): FeedStatus {
    return [...this.states.values()].every((s) => s.live) ? 'live' : 'reconnecting'
  }

  private teardown(s: BoardState): void {
    s.removed = true
    if (s.timer) clearTimeout(s.timer)
    this.clearLiveness(s)
    s.ws?.removeAllListeners()
    s.ws?.on('error', () => {})
    s.ws?.terminate()
    s.ws = undefined
  }

  private gone(st: BoardState): boolean {
    return this.stopped || st.removed
  }

  private delay(attempt: number): number {
    return this.backoff[Math.min(attempt, this.backoff.length - 1)]
  }

  private schedule(st: BoardState): void {
    if (this.gone(st)) return
    this.setLive(st, false)
    st.timer = setTimeout(() => void this.connect(st), this.delay(st.attempt++))
  }

  private async connect(st: BoardState): Promise<void> {
    if (this.gone(st)) return
    try {
      let since = st.cursor ?? this.getCursor(st.slug)
      if (since === undefined) {
        const b = await this.http.get<{ latest_event_id: number }>(`${BASE}/board`, { board: st.slug })
        since = b.latest_event_id
        if (st.cursor === undefined) st.cursor = since
      }
      if (this.gone(st)) return
      const ws = await openEngineSocket(
        this.baseUrl,
        `${BASE}/events`,
        { board: st.slug, since: String(since) },
        this.http
      )
      if (this.gone(st)) {
        ws.on('error', () => {})
        ws.terminate()
        return
      }
      st.ws = ws
      this.startLiveness(st, ws)
      ws.on('message', (data) => this.onMessage(st, data.toString()))
      ws.on('error', () => {})
      ws.on('close', (code) => void this.onClose(st, code))
      this.setLive(st, true)
    } catch {
      this.schedule(st)
    }
  }

  private clearLiveness(st: BoardState): void {
    if (st.pingTimer) clearInterval(st.pingTimer)
    if (st.pongTimer) clearTimeout(st.pongTimer)
    if (st.stableTimer) clearTimeout(st.stableTimer)
    st.pingTimer = st.pongTimer = st.stableTimer = undefined
  }

  private startLiveness(st: BoardState, ws: WebSocket): void {
    const pingMs = this.opts.pingMs ?? 30000
    const pongMs = this.opts.pongTimeoutMs ?? 10000
    const stableMs = this.opts.stableMs ?? 10000
    st.stableTimer = setTimeout(() => {
      st.attempt = 0
    }, stableMs)
    st.pingTimer = setInterval(() => {
      if (st.pongTimer) return
      st.pongTimer = setTimeout(() => ws.terminate(), pongMs)
      try {
        ws.ping()
      } catch {
        ws.terminate()
      }
    }, pingMs)
    ws.on('pong', () => {
      if (st.pongTimer) clearTimeout(st.pongTimer)
      st.pongTimer = undefined
    })
  }

  private onMessage(st: BoardState, raw: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    const f = frame as { events?: unknown; cursor?: unknown }
    if (!Array.isArray(f.events)) return
    st.attempt = 0
    const events = (f.events as Omit<KanbanEvent, 'board'>[])
      .filter((e) => e && typeof e === 'object')
      .map((e) => ({ ...e, board: st.slug }))
    const cursor = typeof f.cursor === 'number' ? f.cursor : events[events.length - 1]?.id
    if (cursor === undefined) return
    try {
      if (events.length) this.emit('events', st.slug, events, cursor)
    } catch (e) {
      // consumer is ours; replaying a poison batch forever is worse than skipping it
      console.error('[kanban-feed] events consumer threw', e)
    }
    st.cursor = cursor
  }

  private async onClose(st: BoardState, code: number): Promise<void> {
    if (this.gone(st)) return
    st.ws = undefined
    this.clearLiveness(st)
    this.setLive(st, false)
    if (code === 4401 || code === 1008) {
      try {
        await this.opts.onAuthRejected?.()
      } catch {
        // fall through to the normal backoff
      }
    }
    this.schedule(st)
  }

  private setLive(st: BoardState, live: boolean): void {
    st.live = live
    this.updateStatus()
  }

  private updateStatus(): void {
    if (this.stopped) return
    const status = this.status()
    if (status !== this.lastStatus) {
      this.lastStatus = status
      this.emit('status', status)
    }
  }
}
