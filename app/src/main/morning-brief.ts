import type { InboxItem } from '../shared/inbox'
import { morningNotification, type PlannedNotification } from './notify-policy'

export const BRIEF_WINDOW_S = 4 * 3600

interface Deps {
  items(): InboxItem[]
  briefTime(): string
  wasNotified(key: string): boolean
  markNotified(key: string): void
  notify(plans: PlannedNotification[]): void
  /** True once the data is fresh since launch/wake (feed seeded, first cron and stuck poll done); until then nothing is decided. */
  ready(): boolean
  /** Enabled routines whose last run failed (shared failedJobs); null = unknown, then nothing is decided. */
  failingJobs(): Promise<number | null>
  /** unix seconds */
  now?: () => number
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** One "Today's summary" notification per day, only inside a window after the set time. */
export class MorningBrief {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000))
  }

  private deciding = false

  async tick(): Promise<void> {
    const time = this.deps.briefTime()
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
    if (!m) return
    const nowS = this.now()
    const d = new Date(nowS * 1000)
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime() / 1000
    if (nowS < target || nowS >= target + BRIEF_WINDOW_S) return
    const key = `brief:${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    if (this.deps.wasNotified(key) || this.deciding) return
    // Stale data (just launched or woken): wait; the next tick decides on fresh data, inside the window.
    if (!this.deps.ready()) return
    this.deciding = true
    try {
      const failing = await this.deps.failingJobs().catch(() => null)
      if (failing === null || !this.deps.ready() || this.deps.wasNotified(key)) return
      this.deps.markNotified(key)
      const plan = morningNotification(this.deps.items(), this.now(), failing)
      if (plan) this.deps.notify([plan])
    } finally {
      this.deciding = false
    }
  }

  start(ms = 60_000): void {
    this.stop()
    void this.tick()
    this.timer = setInterval(() => void this.tick(), ms)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
