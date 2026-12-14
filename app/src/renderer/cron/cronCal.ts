import type { TFunction } from 'i18next'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { formatMonth } from '../../shared/i18n/format'
import { addDays, shortDate, startOfDay } from './dateLabels'
import { pendingFires, type RunItem } from './runsData'

export const HOUR_PX = 56
export const BLOCK_PX = 26
/** A run is drawn as a 30 minute block. */
export const BLOCK_MIN = 30

/** Monday 00:00 (local) of the week containing `t`. */
export const weekStartOf = (t: number): number => {
  const d = new Date(t)
  return addDays(startOfDay(t), -((d.getDay() + 6) % 7))
}

/** Pixels from the top of the 24 h column: by wall-clock hour and minute, so DST weeks line up with the hour labels. */
export const topOf = (t: number): number => {
  const d = new Date(t)
  return Number((((d.getHours() * 60 + d.getMinutes()) * HOUR_PX) / 60).toFixed(2))
}

export interface CalBlock {
  key: string
  job: CronJob
  at: number
  top: number
  past: boolean
  failed: boolean
  live: boolean
  lane: number
  lanes: number
}

/** Blocks of one local day: past = the real runs, future = the computed next fires (enabled jobs only). */
export function dayBlocks(jobs: CronJob[], runs: RunItem[] | null, dayStart: number, now: number): CalBlock[] {
  const out: Omit<CalBlock, 'lane' | 'lanes'>[] = []
  const byKey = new Map(jobs.map((j) => [`${j.profile}:${j.id}`, j]))
  for (const r of runs ?? []) {
    if (startOfDay(r.at) !== dayStart) continue
    const job = byKey.get(`${r.profile}:${r.jobId}`)
    if (!job) continue
    out.push({ key: `r:${r.profile}:${r.jobId}:${r.id}`, job, at: r.at, top: topOf(r.at), past: true, failed: r.status === 'bad', live: r.status === 'live' })
  }
  for (const { job, at } of pendingFires(jobs, dayStart, now)) {
    out.push({ key: `n:${job.profile}:${job.id}:${at}`, job, at, top: topOf(at), past: false, failed: false, live: false })
  }
  out.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
  // Blocks that overlap in time share the column: lanes by greedy packing inside each overlapping cluster.
  const res: CalBlock[] = []
  let cluster: CalBlock[] = []
  let laneEnds: number[] = []
  let clusterEnd = -Infinity
  const flush = () => {
    for (const b of cluster) b.lanes = laneEnds.length
    res.push(...cluster)
    cluster = []
    laneEnds = []
  }
  for (const b of out) {
    if (b.at >= clusterEnd && cluster.length) flush()
    let lane = laneEnds.findIndex((e) => e <= b.at)
    if (lane < 0) lane = laneEnds.length
    laneEnds[lane] = b.at + BLOCK_MIN * 60_000
    clusterEnd = Math.max(clusterEnd, b.at + BLOCK_MIN * 60_000)
    cluster.push({ ...b, lane, lanes: 1 })
  }
  flush()
  return res
}

/** "December 7–13", "Nov 30 – Dec 6", or for one day "December 9"; Hungarian has its own order. */
export function rangeLabel(first: number, days: number, t: TFunction, lang: Lang): string {
  const a = new Date(first)
  const b = new Date(addDays(first, days - 1))
  if (days === 1) return t('cron.range.day', { month: formatMonth(a, lang), day: a.getDate() })
  if (a.getMonth() === b.getMonth()) return t('cron.range.sameMonth', { month: formatMonth(a, lang), from: a.getDate(), to: b.getDate() })
  return t('cron.range.cross', { from: shortDate(first, lang), to: shortDate(b.getTime(), lang) })
}
