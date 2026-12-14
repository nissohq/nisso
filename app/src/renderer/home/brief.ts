import type { TFunction } from 'i18next'
import type { CronJob } from '../../shared/cron'
import type { BotStatus } from '../../shared/home'
import { groupInbox, isTodo, type InboxItem } from '../../shared/inbox'
import { failedJobs } from '../../shared/cron-status'
import { startOfDay } from '../cron/dateLabels'
import { pendingFires, type RunItem } from '../cron/runsData'

export const BRIEF_MAX_ROWS = 6
export const AWAY_LOOKBACK_S = 16 * 3600

/** `failing` = every job whose most recent run failed, whatever the day (same helper as the notification and the phone strip). */
export interface RoutinesToday { ok: number; failed: number; live: number; upcoming: number; failing: CronJob[] }

export function routinesToday(jobs: CronJob[], runs: RunItem[], nowMs: number): RoutinesToday {
  const start = startOfDay(nowMs)
  const today = runs.filter((r) => startOfDay(r.at) === start)
  const failing = failedJobs(jobs)
  return {
    ok: today.filter((r) => r.status === 'ok').length,
    failed: failing.length,
    live: today.filter((r) => r.status === 'live').length,
    upcoming: pendingFires(jobs, start, nowMs).length,
    failing
  }
}

export interface BotCounts { working: number; idle: number; stuckTasks: number }

export function botCounts(bots: BotStatus[], items: InboxItem[]): BotCounts {
  return {
    working: bots.filter((b) => b.state === 'working').length,
    idle: bots.filter((b) => b.state === 'idle' || b.state === 'stuck').length,
    stuckTasks: items.filter((i) => i.kind === 'stuck' && !i.closed).length
  }
}

export interface AwayDelta { newTodo: number; newInfo: number; closed: number }

export function awayDelta(items: InboxItem[], sinceS: number | null, nowS: number): AwayDelta {
  const from = Math.max(sinceS ?? 0, nowS - AWAY_LOOKBACK_S)
  const g = groupInbox(items, nowS)
  return {
    closed: items.filter((i) => i.closed && i.closed.at >= from).length,
    newTodo: [...g.todo, ...g.snoozed].filter((i) => (i.firstAt ?? i.at) >= from).length,
    // not groupInbox().info: that is today-only, but the away window can reach back past midnight.
    newInfo: items.filter((i) => !i.closed && !isTodo(i) && i.at >= from).length
  }
}

export function awayLine(d: AwayDelta, t: TFunction): string {
  const parts = [
    d.newTodo > 0 ? t('home.brief.away.newTodo', { count: d.newTodo }) : '',
    d.newInfo > 0 ? t('home.brief.away.newInfo', { count: d.newInfo }) : '',
    d.closed > 0 ? t('home.brief.away.closed', { count: d.closed }) : ''
  ].filter(Boolean)
  return parts.length ? t('home.brief.away.summary', { parts: parts.join(', ') }) : t('home.brief.away.nothing')
}

export function collapsedLine(todo: number, r: RoutinesToday | null, t: TFunction): string {
  const parts = [todo === 0 ? t('home.brief.nothingWaiting') : t('home.brief.waitingCount', { count: todo })]
  if (r) {
    parts.push(r.failed > 0 ? t('home.brief.routinesFailed', { count: r.failed }) : t('home.brief.routinesOk', { count: r.ok }))
  }
  return parts.join(' · ')
}

export function overflow<T>(rows: T[]): { shown: T[]; more: number } {
  return { shown: rows.slice(0, BRIEF_MAX_ROWS), more: Math.max(0, rows.length - BRIEF_MAX_ROWS) }
}
