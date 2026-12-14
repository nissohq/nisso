import type { CronJob } from './cron'

const RUNNING = new Set(['running', 'in_progress', 'active', 'claimed', 'started'])

export function isRunning(j: CronJob): boolean {
  if (j.live_execution) return true
  return RUNNING.has((j.latest_execution?.status ?? '').toLowerCase())
}

const FAILED = new Set(['error', 'failed', 'failure'])

/** One status per job (what its pill shows and the list filter uses): running > paused > failed > active. */
export type CronStatus = 'run' | 'off' | 'bad' | 'on'

export function hasError(j: CronJob): boolean {
  return !!j.last_error || !!j.latest_execution?.error || FAILED.has((j.latest_execution?.status ?? '').toLowerCase())
}

export function cronStatus(j: CronJob): CronStatus {
  if (isRunning(j)) return 'run'
  if (!j.enabled) return 'off'
  return hasError(j) ? 'bad' : 'on'
}

/** Enabled jobs whose last run failed, whatever the day: the one "still failing" definition (Cron Failed filter, Home brief, morning notification, phone strip). */
export const failedJobs = (jobs: CronJob[]): CronJob[] => jobs.filter((j) => cronStatus(j) === 'bad')
