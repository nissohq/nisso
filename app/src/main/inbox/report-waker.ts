import { EngineHttpError, type EngineHttp } from '../engine-api/http'

const WAITING = '/api/plugins/kanban/nisso/waiting-reports'
const POLL_MS = 30_000
/** Waits between the tries for the same report; after the last one only a newer report opens that conversation again. */
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000]
/** Conversations opened in one poll: after a long absence many may have something waiting. */
const PER_POLL = 3

interface WaitingReport {
  session_id: string
  profile: string
  /** The newest event that waits. */
  event_id: number
}

/** `woken`: it is open in the engine now; `busy`: a turn runs, it takes the report after that; `no`: it cannot be. */
export type WakeResult = 'woken' | 'busy' | 'no'

/**
 * A task's end is reported to the conversation that made it, but the engine only looks for reports for conversations it
 * has open. After a restart, or once the engine let go of an idle one, nobody would hear of it. So the app asks again
 * and again which conversations have a report waiting, and opens those; the engine then delivers it, exactly once.
 */
export class ReportWaker {
  private timer: ReturnType<typeof setInterval> | null = null
  private inflight: Promise<void> | null = null
  private readonly tries = new Map<string, { event: number; count: number; next: number }>()

  constructor(
    private readonly http: Pick<EngineHttp, 'get'>,
    private readonly wake: (sessionId: string, profile: string) => Promise<WakeResult>,
    private readonly now: () => number = Date.now
  ) {}

  start(intervalMs = POLL_MS): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.pollOnce(), intervalMs)
    void this.pollOnce()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  pollOnce(): Promise<void> {
    this.inflight ??= this.poll().finally(() => (this.inflight = null))
    return this.inflight
  }

  private async poll(): Promise<void> {
    let reports: WaitingReport[]
    try {
      const r = await this.http.get<{ reports?: WaitingReport[] }>(WAITING)
      reports = Array.isArray(r?.reports) ? r.reports : []
    } catch (e) {
      // An engine from before this: it has no such list.
      if (e instanceof EngineHttpError && e.status === 404) this.stop()
      else console.warn('[reports] reading the waiting reports failed', e)
      return
    }
    const keyOf = (r: WaitingReport) => `${r.profile}\u0000${r.session_id}`
    const newest = new Map<string, WaitingReport>()
    for (const r of reports) if (r.event_id > (newest.get(keyOf(r))?.event_id ?? -1)) newest.set(keyOf(r), r)
    for (const key of this.tries.keys()) if (!newest.has(key)) this.tries.delete(key)
    let opened = 0
    for (const [key, r] of newest) {
      const t = this.tries.get(key)
      const count = t && t.event === r.event_id ? t.count : 0
      if (count && (count > RETRY_MS.length || this.now() < t!.next)) continue
      if (opened >= PER_POLL) return
      try {
        if ((await this.wake(r.session_id, r.profile)) === 'busy') continue
      } catch (e) {
        console.warn('[reports] opening a conversation for its report failed', e)
      }
      opened++
      this.tries.set(key, { event: r.event_id, count: count + 1, next: this.now() + (RETRY_MS[count] ?? 0) })
    }
  }
}
