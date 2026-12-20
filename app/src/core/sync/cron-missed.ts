import { occurrencesOn } from '../../renderer/cron/cronExpr'

/**
 * A missed run (spec 2026-12-18 decision 3): the machine that is not a job's home watches the jobs it holds paused for
 * the other one. When the home has not been seen since before one of the job's run times and that run's grace is over,
 * the run is missed: one inbox item per job, with the latest missed time. Nothing runs by itself; the owner runs it
 * here once or moves the job here.
 *
 * Read literally, the spec raises the item only after the home was away for one interval plus the grace; for a daily
 * job that is a whole day late (a Mac asleep through the morning would never raise it). The rule here (away since
 * before the run time, plus the grace) is the same for short intervals and tells a daily job's missed run at once.
 *
 * The home's last run per job comes from what it publishes each pass (`cronlast-<machine>.json`): a run time it covers
 * is never missed, and an open item goes as soon as the home tells of a run at or after its missed time (the spec's "a
 * newer run arrives from home"). Being seen again alone does not clear it: the home may have skipped that run.
 *
 * A machine that did not reach the other one this pass cannot tell the other one down from being cut off itself. It
 * raises a new item only while it is online itself (`watch.onlineSince`: since when, through a sleep or an outage), and
 * only once it has been online for one grace past the due time: a due time that passed while it slept or was offline
 * waits one grace after it is back, so a wake-up without network, or the first seconds after one, raise nothing. Without
 * a watch, or when this pass reached the other machine, the rule above alone. What is open stays either way.
 */

export const MISSED_GRACE_MS = 10 * 60_000
/** A job's missed grace: its own `grace_minutes`, else MISSED_GRACE_MS. */
export const missedGraceMs = (graceMinutes: number | null | undefined): number => (graceMinutes && graceMinutes > 0 ? graceMinutes * 60_000 : MISSED_GRACE_MS)

/** A job this machine holds paused for its home on the other machine (`cron-sync.ts` builds them from its state). */
export interface HeldJob {
  profile: string
  uid: string
  /** As the sync keeps it: a cron expression, `every <n>m`, or the time of a one-shot. */
  schedule: string
  ownerPaused: boolean
  /** The newest run known (the home's note, or one here), ms. */
  lastRun: number | null
  /** The job's own grace (`grace_minutes`); the default when unset. */
  graceMinutes?: number | null
  /** A one-shot that ran, or a job with no runs left. */
  done?: boolean
  /** The latest missed time the owner acted on here (ran it here once). */
  handled?: number | null
  /** The missed time of the item that is open now. */
  open?: number | null
}

export interface MissedRun {
  profile: string
  uid: string
  due: number
}

const DAY = 86_400_000
/** How far back a cron schedule is looked at (a missed time older than this is not told). */
const LOOK_BACK_DAYS = 400

/** The latest run time of the schedule in (after, upTo]; null when there is none or the schedule cannot be read. */
export function latestRun(schedule: string, after: number, upTo: number, anchor: number = after): number | null {
  if (upTo <= after) return null
  const every = /^every (\d+)m$/.exec(schedule.trim())
  if (every) {
    const step = Number(every[1]) * 60_000
    if (!step) return null
    const t = anchor + Math.floor((upTo - anchor) / step) * step
    return t > after && t > anchor ? t : null
  }
  if (schedule.trim().split(/\s+/).length >= 5) {
    const end = new Date(upTo)
    for (let i = 0; i < LOOK_BACK_DAYS; i++) {
      const day = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i)
      if (day.getTime() + DAY <= after) return null
      const slots = occurrencesOn(schedule, day)
      if (!slots) return null
      for (let s = slots.length - 1; s >= 0; s--) {
        const t = slots[s].getTime()
        if (t <= upTo && t > after) return t
        if (t <= after) return null
      }
    }
    return null
  }
  const once = Date.parse(schedule)
  return Number.isFinite(once) && once > after && once <= upTo ? once : null
}

/** The items that should be open now: one per job, the latest missed time. Pure. */
/** This machine's view of the network for a pass: it reached the other machine; it has been online since (null: offline). */
export interface MissedWatch {
  reached: boolean
  onlineSince: number | null
}

export function missedRuns(o: { jobs: HeldJob[]; homeSeenAt: number | null; now: number; watch?: MissedWatch }): MissedRun[] {
  const out: MissedRun[] = []
  for (const j of o.jobs) {
    if (j.ownerPaused || j.done) continue
    const grace = missedGraceMs(j.graceMinutes)
    const handled = j.handled ?? -Infinity
    const last = j.lastRun ?? null
    // The open one stays until a newer run comes from the home, or the owner acted on it.
    const keep = j.open != null && j.open > handled && !(last !== null && last >= j.open) ? j.open : null
    let fresh: number | null = null
    const mayRaise = !o.watch || o.watch.reached || (o.watch.onlineSince !== null && o.now - o.watch.onlineSince >= grace)
    if (o.homeSeenAt !== null && mayRaise) {
      const after = Math.max(last ?? -Infinity, handled, o.homeSeenAt)
      fresh = latestRun(j.schedule, after, o.now - grace, last ?? o.homeSeenAt)
    }
    const due = Math.max(keep ?? -Infinity, fresh ?? -Infinity)
    if (Number.isFinite(due)) out.push({ profile: j.profile, uid: j.uid, due })
  }
  return out
}

/**
 * Since when this machine has been online (null: offline, or asleep). Never measured from the passes: a pass can take
 * minutes exactly while the other machine hangs. `sample` follows the network state (a timer of its own on the Mac),
 * `suspend` / `resume` a sleep. It starts at its creation (after a start: one grace before a new item).
 */
export function onlineTracker(now: number, online: boolean) {
  let since: number | null = online ? now : null
  return {
    sample(t: number, isOnline: boolean): number | null {
      if (!isOnline) since = null
      else if (since === null) since = t
      return since
    },
    suspend(): void {
      since = null
    },
    resume(t: number, isOnline: boolean): void {
      since = isOnline ? t : null
    },
    since: (): number | null => since
  }
}
