import { isSnoozed, isTodo, type InboxItem } from '../../shared/inbox'
import { mergeBurst, reminderNotification, snoozeEndNotification, type PlannedNotification } from '../notify-policy'
import type { InboxStore } from './store'

export type TimersStore = Pick<InboxStore, 'items' | 'unsnooze' | 'markReminded'>

const H = 3600
export const REMIND_AFTER_S = 24 * H

/**
 * Time-driven inbox rules (all state lives in the store file, so a restart changes nothing):
 * held questions, snooze expiry, one reminder after 24 h. Nothing closes by itself: what waits for the owner stays.
 * `now` returns unix seconds (same unit as the store).
 */
export class InboxTimers {
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<void> | null = null

  constructor(
    private readonly store: TimersStore,
    private readonly notify: (n: PlannedNotification[]) => void,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    /** Hands the held questions whose time is up to the owner. */
    private readonly release?: () => Promise<void>
  ) {}

  start(ms = 60_000): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), ms)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Never throws; overlapping calls share one run. */
  tick(): Promise<void> {
    if (!this.running) {
      this.running = this.run()
        .catch((e) => console.error('[inbox-timers] tick failed', e))
        .finally(() => {
          this.running = null
        })
    }
    return this.running
  }

  private emit(n: PlannedNotification[]): void {
    if (!n.length) return
    try {
      this.notify(n)
    } catch (e) {
      console.error('[inbox-timers] notify failed', e)
    }
  }

  private async run(): Promise<void> {
    try {
      await this.release?.()
    } catch (e) {
      console.error('[inbox-timers] release failed', e)
    }
    const t = this.now()
    const snoozeEnds: PlannedNotification[] = []
    const reminders: PlannedNotification[] = []
    const justUnsnoozed = new Set<string>()
    // a) snooze expiry
    for (const i of this.store.items()) {
      if (!isTodo(i) || typeof i.snoozedUntil !== 'number' || i.snoozedUntil > t) continue
      try {
        this.store.unsnooze(i.key)
        justUnsnoozed.add(i.key)
        snoozeEnds.push(snoozeEndNotification(i))
      } catch (e) {
        console.error('[inbox-timers] unsnooze failed', i.key, e)
      }
    }
    // b) reminder; fresh read so the unsnoozed items are current
    for (const i of this.store.items()) {
      if (!isTodo(i) || isSnoozed(i, t) || justUnsnoozed.has(i.key)) continue
      if (i.remindedAt !== undefined || t - (i.firstAt ?? i.at) < REMIND_AFTER_S) continue
      try {
        this.store.markReminded(i.key)
        reminders.push(reminderNotification(i))
      } catch (e) {
        console.error('[inbox-timers] reminder failed', i.key, e)
      }
    }
    this.emit(mergeBurst({ snoozeEnds, reminders }))
  }
}
