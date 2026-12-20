import type { TFunction } from 'i18next'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { errorOf, hasError, isRunning } from './cronUtil'
import { capitalize, clockHM, clockOf, shortDate, startOfDay, WEEKDAY_EVERY_KEYS, weekdayName, weekdayOf } from './dateLabels'
import { nextRunAt } from './nextRun'
import { toMs, type RunItem } from './runsData'

const num = /^\d+$/

/** Weekday numbers (0 = Sunday … 6, 7 = Sunday) of a plain list `1,3,5` or the range `1-5`; null for anything else. */
function weekdays(src: string): number[] | null {
  if (src === '1-5') return [1, 2, 3, 4, 5]
  if (src === '0-6') return [0, 1, 2, 3, 4, 5, 6]
  if (!/^[0-7](,[0-7])*$/.test(src)) return null
  return [...new Set(src.split(',').map((d) => Number(d) % 7))]
}

/** Common cron expressions in words (UI language); the raw expression for everything unknown or complex. */
export function scheduleText(job: CronJob, t: TFunction, lang: Lang): string {
  const s = job.schedule
  if (!s || s.kind !== 'cron' || !s.expr) return s?.display || job.schedule_display || s?.expr || ''
  const expr = s.expr.trim()
  const p = expr.split(/\s+/)
  if (p.length !== 5) return expr
  const [mi, h, dom, mon, dow] = p
  if (dom !== '*' || mon !== '*') return expr
  let r: RegExpExecArray | null
  if ((r = /^\*\/(\d+)$/.exec(mi)) && h === '*' && dow === '*' && Number(r[1]) >= 1 && Number(r[1]) < 60 && 60 % Number(r[1]) === 0) return t('cron.sched.everyMinutes', { count: Number(r[1]) })
  if (mi === '0' && h === '*' && dow === '*') return t('cron.sched.hourly')
  if (!num.test(mi) || !num.test(h) || Number(mi) > 59 || Number(h) > 23) return expr
  const time = clockHM(Number(h), Number(mi), lang)
  if (dow === '*') return t('cron.sched.daily', { time })
  const days = weekdays(dow)
  if (!days) return expr
  if (days.length === 7) return t('cron.sched.daily', { time })
  const order = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
  if (order.join() === '1,2,3,4,5') return t('cron.sched.weekdays', { time })
  if (order.length === 1) return t('cron.sched.dayAt', { day: t(WEEKDAY_EVERY_KEYS[order[0]]), time })
  return t('cron.sched.dayAt', { day: order.map((d, i) => (i === 0 ? capitalize(weekdayName(d, lang)) : weekdayName(d, lang))).join(', '), time })
}

const dayDiff = (t: number, now: number): number => Math.round((startOfDay(t) - startOfDay(now)) / 86_400_000)

/** "today 9:00", "tomorrow 9:00", "Monday 8:00" (within a week), otherwise "Dec 14, 8:00". */
export function whenText(at: number, now: number, t: TFunction, lang: Lang): string {
  const diff = dayDiff(at, now)
  const time = clockOf(at, lang)
  if (diff === 0) return t('cron.when.today', { time })
  if (diff === 1) return t('cron.when.tomorrow', { time })
  if (diff === -1) return t('cron.when.yesterday', { time })
  if (Math.abs(diff) < 7) return t('cron.sched.dayAt', { day: weekdayOf(at, lang), time })
  return t('cron.when.dateAt', { date: shortDate(at, lang), time })
}

/** `On · last today 9:00 · next tomorrow 9:00` / `Paused · last Monday 11:00`. */
export function statusLine(job: CronJob, nowMs: number, t: TFunction, lang: Lang): string {
  const last = toMs(job.last_run_at)
  const lastPart = last ? t('cron.status.lastRun', { when: whenText(last, nowMs, t, lang) }) : t('cron.status.neverRan')
  if (!job.enabled) return t('cron.status.paused', { last: lastPart })
  const next = nextRunAt(job, nowMs)
  return next ? t('cron.status.onNext', { last: lastPart, next: whenText(next, nowMs, t, lang) }) : t('cron.status.on', { last: lastPart })
}

export type JobState = 'failed' | 'on' | 'paused' | 'running'

const mine = (job: CronJob, runs: RunItem[]): RunItem[] => runs.filter((r) => r.jobId === job.id && (!r.profile || r.profile === job.profile))

/** The latest finished run of the job, when the runs are known. */
function lastFinished(job: CronJob, runs: RunItem[] | null): RunItem | null {
  if (!runs) return null
  let best: RunItem | null = null
  for (const r of mine(job, runs)) if (r.status !== 'live' && (!best || r.at > best.at)) best = r
  return best
}

/** One state per job: running wins, then paused, then failed (the last finished run, else the job's own error), else on. */
export function jobState(job: CronJob, runs: RunItem[] | null): JobState {
  if (isRunning(job) || (runs && mine(job, runs).some((r) => r.status === 'live'))) return 'running'
  if (!job.enabled) return 'paused'
  const last = lastFinished(job, runs)
  if (last) return last.status === 'bad' ? 'failed' : 'on'
  return hasError(job) ? 'failed' : 'on'
}

/** `The last run failed: <first line>`; empty when the job is not failed. */
export function errorLine(job: CronJob, runs: RunItem[] | null, t: TFunction): string {
  if (jobState(job, runs) !== 'failed') return ''
  const last = lastFinished(job, runs)
  const why = ((last?.status === 'bad' && last.error) || errorOf(job) || '').split('\n')[0].trim()
  return why ? t('cron.status.lastFailedWhy', { why }) : t('cron.status.lastFailed')
}

/**
 * Which machine runs the job (spec 2026-12-18): "runs on the Mac" / "runs on the VPS", or "moving to …" while a move is
 * not taken over yet. Null with one machine (the listing sets `runs_on` only when two are paired).
 */
export function machineText(job: Pick<CronJob, 'runs_on' | 'moving'>, t: TFunction): string | null {
  if (!job.runs_on) return null
  if (job.moving) return t(job.runs_on === 'vps' ? 'cron.table.movingToVps' : 'cron.table.movingToMac')
  return t(job.runs_on === 'vps' ? 'cron.table.runsOnVps' : 'cron.table.runsOnMac')
}

/** Where the job can be moved: the other machine; null with one machine, or while a move is on its way. */
export function moveTarget(job: Pick<CronJob, 'runs_on' | 'moving'>): 'mac' | 'vps' | null {
  if (!job.runs_on || job.moving) return null
  return job.runs_on === 'vps' ? 'mac' : 'vps'
}

/** How often a list is read again while a job is on its way to its new home (the handover waits up to 3 min). */
export const MOVE_POLL_MS = 15_000

export const moveLabelKey = (to: 'mac' | 'vps'): string => (to === 'vps' ? 'cron.action.moveToVps' : 'cron.action.moveToMac')
