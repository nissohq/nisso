import { useCallback, useEffect, useRef, useState } from 'react'
import type { CronJob, CronRun } from '../../shared/cron'
import { occurrencesOn } from './cronExpr'
import { addDays } from './dateLabels'

export function toMs(t: number | string | null | undefined): number {
  if (t == null || t === '') return 0
  const d = typeof t === 'number' ? new Date(t < 1e12 ? t * 1000 : t) : new Date(t)
  return d.getTime() || 0
}

export function isOutputDoc(r: CronRun): boolean {
  return r.source === 'cron_output' || r.id.startsWith('cron_output:')
}

const FAIL_TITLE = /^\s*(FAILED|CANCELLED|MISSED)\b/i
const LIVE_TITLE = /^\s*RUNNING\b/i

/** The engine carries the outcome in the title ("FAILED · …"); older shapes with status/error stay recognised. */
export function runFailed(r: CronRun): boolean {
  const s = String((r.status as string | undefined) ?? '').toLowerCase()
  return FAIL_TITLE.test(String(r.title ?? '')) || s === 'error' || s === 'failed' || !!r.error
}

function titleReason(title: string): string {
  const i = title.indexOf('· ')
  return i >= 0 ? title.slice(i + 2).trim() : ''
}

/** What the Runs view should open on (implemented by the Runs sub-view). */
export interface RunsFilter {
  jobId?: string
  profile?: string
  runId?: string
  day?: number
  onlyFailed?: boolean
}

export type RunStatus = 'ok' | 'bad' | 'live'

export interface RunItem {
  id: string
  jobId: string
  jobName: string
  profile: string
  at: number
  end: number | null
  status: RunStatus
  preview: string
  error: string | null
  sessionId: string | null
  raw: CronRun
}

/** One run in the shape every Cron view reads; null when it has no usable start time. */
export function normalizeRun(job: CronJob, r: CronRun): RunItem | null {
  const at = toMs(r.started_at)
  if (!at) return null
  const status: RunStatus = r.is_active || LIVE_TITLE.test(String(r.title ?? '')) ? 'live' : runFailed(r) ? 'bad' : 'ok'
  const preview = String(r.preview ?? '')
  const errText = (typeof r.error === 'string' && r.error) || titleReason(String(r.title ?? '')) || preview
  return {
    id: r.id,
    jobId: job.id,
    jobName: job.name || job.id,
    profile: job.profile,
    at,
    end: toMs(r.ended_at) || null,
    status,
    preview,
    error: status === 'bad' ? errText : null,
    sessionId: r.source === 'cron' ? r.id : null,
    raw: r
  }
}

/** All runs of all jobs, newest first, and whether every per-job fetch failed (so "no runs" is unknown, not zero). */
export async function fetchRunsResult(
  jobs: CronJob[],
  opts: { limit?: number; concurrency?: number } = {}
): Promise<{ runs: RunItem[]; allFailed: boolean }> {
  const limit = opts.limit ?? 100
  const workers = Math.max(1, opts.concurrency ?? 4)
  const out: RunItem[] = []
  let next = 0
  let failures = 0
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]
      try {
        const rs = await window.nisso.cronRuns(job.id, limit, job.profile)
        for (const r of rs ?? []) {
          const item = normalizeRun(job, r)
          if (item) out.push(item)
        }
      } catch {
        /* job without history (e.g. deleted) */
        failures++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, worker))
  return { runs: out.sort((a, b) => b.at - a.at), allFailed: jobs.length > 0 && failures === jobs.length }
}

/** All runs of all jobs, newest first. Per-job fetches are limited in parallel; a failing job contributes nothing. */
export async function fetchAllRuns(jobs: CronJob[], opts: { limit?: number; concurrency?: number } = {}): Promise<RunItem[]> {
  return (await fetchRunsResult(jobs, opts)).runs
}

const TTL_MS = 60_000
interface Loaded { runs: RunItem[]; allFailed: boolean }
const cache = new Map<string, { at: number } & Loaded>()
const inflight = new Map<string, Promise<Loaded>>()

export function clearRunsCache(): void {
  cache.clear()
  inflight.clear()
}

const keyOf = (jobs: CronJob[]) => jobs.map((j) => `${j.profile}:${j.id}`).sort().join('|')

function load(jobs: CronJob[], force: boolean): Promise<Loaded> {
  const key = keyOf(jobs)
  const hit = cache.get(key)
  if (!force && hit && !hit.allFailed && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit)
  const pending = inflight.get(key)
  if (pending && !force) return pending
  const p: Promise<Loaded> = fetchRunsResult(jobs)
    .then((res) => {
      if (inflight.get(key) === p) cache.set(key, { at: Date.now(), ...res })
      return res
    })
    .finally(() => {
      if (inflight.get(key) === p) inflight.delete(key)
    })
  inflight.set(key, p)
  return p
}

export function useCronRuns(jobs: CronJob[] | null): { runs: RunItem[] | null; failed: boolean; reload(): void } {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [tick, setTick] = useState(0)
  const forced = useRef(false)
  const key = jobs ? keyOf(jobs) : null

  useEffect(() => {
    if (!jobs) return
    let live = true
    const force = forced.current
    forced.current = false
    void load(jobs, force).then((r) => live && setLoaded(r))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick])

  const reload = useCallback(() => {
    forced.current = true
    setTick((t) => t + 1)
  }, [])
  return { runs: jobs && loaded ? loaded.runs : null, failed: !!jobs && !!loaded?.allFailed, reload }
}

/** More fires than this in one day (every few minutes) would only smear a day view. */
const MAX_PER_JOB = 24

/** Fires of enabled jobs still to come on the day starting at `dayStart` (after `now`); jobs with more than `maxPerJob` slots are skipped. */
export function pendingFires(jobs: CronJob[], dayStart: number, now: number, maxPerJob = MAX_PER_JOB): { job: CronJob; at: number }[] {
  const dayEnd = addDays(dayStart, 1)
  const out: { job: CronJob; at: number }[] = []
  for (const j of jobs) {
    if (!j.enabled) continue
    let slots: number[] = []
    if (j.schedule?.kind === 'cron') slots = (occurrencesOn(j.schedule.expr, new Date(dayStart)) ?? []).map((d) => d.getTime())
    else {
      const n = toMs(j.next_run_at)
      if (n >= dayStart && n < dayEnd) slots = [n]
    }
    if (slots.length > maxPerJob) continue
    for (const s of slots) if (s > now) out.push({ job: j, at: s })
  }
  return out
}
