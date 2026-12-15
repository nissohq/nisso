import type { CronJob, CronRun } from './cron'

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

/** A run that is an output document, not a conversation. */
export function isOutputDoc(r: CronRun): boolean {
  return r.source === 'cron_output' || String(r.id).startsWith('cron_output:')
}

const FAIL_TITLE = /^\s*(FAILED|CANCELLED|MISSED)\b/i

/** The engine carries the outcome in the title ("FAILED · …"); older shapes with status/error stay recognised. */
export function runFailed(r: CronRun): boolean {
  const s = String((r.status as string | undefined) ?? '').toLowerCase()
  return FAIL_TITLE.test(String(r.title ?? '')) || s === 'error' || s === 'failed' || !!r.error
}
