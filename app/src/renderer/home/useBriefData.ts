import { useEffect, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import type { BotStatus } from '../../shared/home'
import { useCronRuns, type RunItem } from '../cron/runsData'
import { useBotList } from '../hooks/useBotNames'
import { useServerRecovery } from '../hooks/useServerRecovery'

const BOT_POLL_MS = 15_000
const TICK_MS = 60_000

export interface BriefData {
  bots: BotStatus[] | null
  botsDown: boolean
  jobs: CronJob[] | null
  jobsDown: boolean
  runs: RunItem[] | null
  /** Every per-job runs fetch failed: the routine counts are unknown, not zero. */
  runsDown: boolean
  /** Ticks every 60 s, so the date and "today" roll over at midnight without a reload. */
  nowMs: number
}

/** Everything the Today's summary card reads, loaded once (bots, cron jobs + runs). */
export function useBriefData(server: 'up' | 'down' = 'up'): BriefData {
  const api = window.nisso
  // null = never loaded: only then does a failure show "Unavailable."; later failures keep the stale list.
  const { bots, failed: botsDown, refresh: refreshBots } = useBotList(BOT_POLL_MS)
  const recovered = useServerRecovery(server)
  const [jobs, setJobs] = useState<CronJob[] | null>(null)
  const [jobsDown, setJobsDown] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const { runs, failed: runsDown, reload: reloadRuns } = useCronRuns(jobs)

  useEffect(() => {
    if (recovered > 0) void refreshBots()
  }, [recovered, refreshBots])

  useEffect(() => {
    let live = true
    const load = () =>
      void Promise.resolve()
        .then(() => api.cronJobs('all'))
        .then((j) => live && (setJobs(j ?? []), setJobsDown(false)))
        .catch(() => live && setJobsDown(true))
    load()
    const t = setInterval(() => {
      load()
      reloadRuns()
      if (live) setNowMs(Date.now())
    }, TICK_MS)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [api, recovered, reloadRuns])

  return { bots, botsDown, jobs, jobsDown, runs: runsDown ? null : runs, runsDown, nowMs }
}
