import { autoCloses, isSnoozed, isTodo, type InboxItem } from '../../shared/inbox'
import { expiredNotification, mergeBurst, reminderNotification, snoozeEndNotification, type PlannedNotification } from '../notify-policy'
import type { InboxActions } from './actions'
import type { InboxStore } from './store'

export type TimersStore = Pick<InboxStore, 'items' | 'unsnooze' | 'markReminded'>
export type TimersActions = Pick<InboxActions, 'closeWithoutAnswer'>

const H = 3600
export const REMIND_AFTER_S = 24 * H
export const CLOSE_AFTER_S = 72 * H
export const CLOSE_AFTER_REMINDER_S = 48 * H

/**
 * Time-driven inbox rules (all state lives in the store file, so a restart changes nothing):
 * snooze expiry, one reminder after 24 h, auto-close at max(first + 72 h, reminder + 48 h).
 * `now` returns unix seconds (same unit as the store).
 */
export class InboxTimers {
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<void> | null = null

  constructor(
    private readonly store: TimersStore,
    private readonly actions: TimersActions,
    private readonly notify: (n: PlannedNotification[]) => void,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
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
    const t = this.now()
    const snoozeEnds: PlannedNotification[] = []
    const reminders: PlannedNotification[] = []
    const expired: PlannedNotification[] = []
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
    // b) reminder, c) auto-close; fresh read so the unsnoozed items are current
    for (const i of this.store.items()) {
      if (!isTodo(i) || isSnoozed(i, t) || justUnsnoozed.has(i.key)) continue
      const first = i.firstAt ?? i.at
      let reminded = i.remindedAt
      if (reminded === undefined && t - first >= REMIND_AFTER_S) {
        try {
          this.store.markReminded(i.key)
          reminded = t
          reminders.push(reminderNotification(i))
        } catch (e) {
          console.error('[inbox-timers] reminder failed', i.key, e)
          continue
        }
      }
      if (autoCloses(i) && t >= Math.max(first + CLOSE_AFTER_S, (reminded ?? first) + CLOSE_AFTER_REMINDER_S)) {
        try {
          const closed = await this.actions.closeWithoutAnswer(i, 'expired')
          // false = the task is gone (404): nothing to announce.
          if (closed !== false) expired.push(expiredNotification(i))
        } catch (e) {
          // Retried on the next tick.
          console.error('[inbox-timers] auto-close failed', i.key, e)
        }
      }
    }
    this.emit(mergeBurst({ snoozeEnds, reminders, expired }))
  }
}
