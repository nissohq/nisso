import type { CronJob } from '../../shared/cron'
import { cronStatus, failedJobs, hasError, isRunning, type CronStatus } from '../../shared/cron-status'

export { cronStatus, failedJobs, hasError, isRunning }
export type { CronStatus }

export const errorOf = (j: CronJob): string => j.last_error || j.latest_execution?.error || ''

/** Routine table filter: Active = enabled, Failed = enabled with a failed last run, Paused = paused. */
export type CronFilter = 'on' | 'bad' | 'off' | 'all'

export function matchesFilter(j: CronJob, f: CronFilter): boolean {
  if (f === 'all') return true
  if (f === 'off') return !j.enabled
  if (f === 'bad') return cronStatus(j) === 'bad'
  return j.enabled
}

let asked: { profile: string; id: string } | null = null
/** Another screen sets this before it navigates to one job; the Cron page reads it once. */
export function writeCronJob(job: { profile: string; id: string }): void {
  asked = job
}
export function takeCronJob(): { profile: string; id: string } | null {
  const job = asked
  asked = null
  return job
}

/** Home sets this before navigating to the failed jobs; the Cron page reads it once. */
const FILTER_KEY = 'nisso.cron.filter'
export function writeCronFilter(f: CronFilter): void {
  try {
    localStorage.setItem(FILTER_KEY, f)
  } catch {
    /* storage unavailable: not remembered */
  }
}
/** One-shot: returns the filter Home asked for (and forgets it), otherwise Active. */
export function takeCronFilter(): CronFilter {
  try {
    const v = localStorage.getItem(FILTER_KEY)
    localStorage.removeItem(FILTER_KEY)
    if (v === 'on' || v === 'bad' || v === 'off' || v === 'all') return v
  } catch {
    /* ignore */
  }
  return 'on'
}
