import { EventEmitter } from 'node:events'
import type { InboxItem } from '../../shared/inbox'
import { SHARE_PROFILE } from '../../shared/sharing'
import type { EngineHttp } from '../engine-api/http'
import type { InboxStore } from './store'

interface CronJob {
  id: string
  name?: string | null
  enabled?: boolean
  last_run_at?: string | null
  profile?: string
}

interface CronRun {
  id: string
  title?: string | null
  preview?: string | null
  started_at?: number | null
  ended_at?: number | null
  last_active?: number | null
  is_active?: boolean
}

const FAIL_RE = /fail|error|hiba|cancel/i
const isFailed = (r: CronRun): boolean => !!r.title && FAIL_RE.test(r.title)

export class CronPoller extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null
  private inflight: Promise<InboxItem[]> | null = null
  private polled = false
  private readonly seenActive = new Set<string>()
  private readonly lastRunAt = new Map<string, string>()

  constructor(
    private readonly http: EngineHttp,
    private readonly store: InboxStore,
    private readonly intervalMs = 60_000,
    private readonly now: () => number = () => Date.now()
  ) {
    super()
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.pollOnce(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  pollOnce(): Promise<InboxItem[]> {
    if (!this.inflight) {
      this.inflight = this.poll()
        .then((items) => {
          this.emit('polled')
          // Interval polls have no caller: consumers (notifications) listen here.
          if (items.length) {
            try {
              this.emit('items', items)
            } catch (e) {
              console.error('[cron-poller] items consumer threw', e)
            }
          }
          return items
        })
        .finally(() => {
          this.inflight = null
        })
    }
    return this.inflight
  }

  private async poll(): Promise<InboxItem[]> {
    let jobs: CronJob[]
    try {
      const r = await this.http.get<CronJob[]>('/api/cron/jobs', { profile: 'all' })
      jobs = Array.isArray(r) ? r : []
    } catch (e) {
      console.warn('[cron-poller] jobs fetch failed', e)
      return []
    }
    const first = !this.polled
    this.polled = true
    const out: InboxItem[] = []
    for (const job of jobs) {
      if (!job || job.enabled === false || !job.id) continue
      // A share is not the owner's bot: its jobs are not the owner's news.
      if (job.profile && SHARE_PROFILE.test(job.profile)) continue
      const last = job.last_run_at ?? undefined
      const changed = last !== undefined && this.lastRunAt.get(job.id) !== last
      if (!changed && !(first && last)) continue
      try {
        const r = await this.processJob(job)
        out.push(...r.items)
        // A run still active means last_run_at may not change when it finishes: keep refetching.
        if (r.active) this.lastRunAt.delete(job.id)
        else if (last !== undefined) this.lastRunAt.set(job.id, last)
      } catch (e) {
        console.warn(`[cron-poller] job ${job.id} failed`, e)
      }
    }
    return out
  }

  private async processJob(job: CronJob): Promise<{ items: InboxItem[]; active: boolean }> {
    const res = await this.http.get<{ runs?: CronRun[] }>(`/api/cron/jobs/${encodeURIComponent(job.id)}/runs`, {
      profile: job.profile,
      limit: 5
    })
    const runs = Array.isArray(res?.runs) ? res.runs : []
    const finished = runs.filter((r) => !r.is_active)
    const active = finished.length < runs.length
    for (const r of runs) if (r.is_active) this.seenActive.add(r.id)
    if (finished.length === 0) return { items: [], active }
    const cursor = this.store.cronCursor(job.id)
    if (cursor === undefined && !finished.some((r) => this.seenActive.has(r.id))) {
      this.store.setCronCursor(job.id, finished[0].id)
      return { items: [], active }
    }
    const idx = cursor === undefined ? -1 : finished.findIndex((r) => r.id === cursor)
    const fresh = idx === -1 ? finished : finished.slice(0, idx)
    for (const r of finished) this.seenActive.delete(r.id)
    const added: InboxItem[] = []
    // The job's two newest runs both failed: the newest failure escalates (a new, notifying item).
    const escalate = finished.length >= 2 && isFailed(finished[0]) && isFailed(finished[1])
    for (const run of [...fresh].reverse()) {
      const item = this.toItem(job, run, escalate && run === finished[0])
      if (this.store.upsertCron(item)) added.push(item)
    }
    // A dismissed escalated failure stays dismissed across restarts.
    if (escalate && fresh.length === 0 && !this.store.isDismissed(`cron:${job.id}:${finished[0].id}`)) {
      const item = this.toItem(job, finished[0], true)
      if (this.store.upsertCron(item)) added.push(item)
    }
    this.clearOlderFailures(job.id, finished)
    this.supersedeOlderFailures(job.id, finished)
    if (fresh.length > 0) this.store.setCronCursor(job.id, finished[0].id)
    return { items: added, active }
  }

  /** A later run that did not fail resolves every older failed item of the job (including ones past the 5-run window). */
  private clearOlderFailures(jobId: string, finished: CronRun[]): void {
    const ok = finished.findIndex((r) => !isFailed(r))
    if (ok < 0) return
    for (const it of this.store.items()) {
      if (it.kind !== 'failed' || it.jobId !== jobId) continue
      const pos = finished.findIndex((r) => r.id === it.runId)
      if (pos === -1 || pos > ok) this.store.resolve(it.key)
    }
  }

  /** A failed job is one to-do: the newest failed run's item replaces the job's older failed items (they are to-dos now, so they must not pile up). */
  private supersedeOlderFailures(jobId: string, finished: CronRun[]): void {
    if (!isFailed(finished[0])) return
    const newest = `cron:${jobId}:${finished[0].id}`
    if (!this.store.items().some((i) => i.key === newest)) return
    for (const it of this.store.items()) if (it.kind === 'failed' && it.jobId === jobId && it.key !== newest) this.store.resolve(it.key)
  }

  private toItem(job: CronJob, run: CronRun, escalated = false): InboxItem {
    // A failed run keeps its key; kind 'failed' makes the icon and the notification say that it failed.
    const failed = isFailed(run)
    return {
      key: `cron:${job.id}:${run.id}`,
      kind: failed ? 'failed' : 'cron',
      title: job.name || job.id,
      who: 'cron',
      jobId: job.id,
      runId: run.id,
      ...(failed && job.profile ? { cronProfile: job.profile } : {}),
      summary: run.preview ?? undefined,
      ...(failed && escalated ? { escalated: true } : {}),
      at: Math.floor(run.ended_at ?? run.last_active ?? run.started_at ?? this.now() / 1000)
    }
  }
}
