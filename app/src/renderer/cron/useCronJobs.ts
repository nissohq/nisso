import { useCallback, useEffect, useMemo, useState } from 'react'
import { adminErrorText } from '../../shared/admin'
import type { CronJob } from '../../shared/cron'
import { useT } from '../i18n/I18nProvider'
import { jobKey } from './CronList'
import { MOVE_POLL_MS } from './cronText'
import { useCronRuns } from './runsData'

export interface CronNotice {
  ok: boolean
  text: string
}

/** Jobs that the caller has read already. */
export interface CronSource {
  /** Null: not read yet. */
  jobs: CronJob[] | null
  reload(): void
  /** The runs are asked for job by job: only when something shows them. */
  needsRuns: boolean
}

/** The scheduled jobs of every bot with their runs (or those of `source`), and what can be done to one job (the Mac's page and the phone's). */
export function useCronJobs(source?: CronSource) {
  const { t } = useT()
  const [own, setJobs] = useState<CronJob[] | null>(null)
  const jobs = source ? source.jobs : own
  const [error, setError] = useState<string | null>(null)
  const [override, setOverride] = useState<Record<string, boolean>>({})
  const [notice, setNotice] = useState<CronNotice | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const { runs, reload: reloadRuns } = useCronRuns(source && !source.needsRuns ? null : jobs)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const reloadSource = source?.reload
  const load = useCallback(() => {
    if (reloadSource) return reloadSource()
    Promise.resolve()
      .then(() => window.nisso.cronJobs('all'))
      .then((r) => {
        setJobs(r ?? [])
        setOverride({})
        setError(null)
      })
      .catch((e) => setError(adminErrorText(e) || t('cron.err.load')))
  }, [t, reloadSource])
  const isOwn = !source
  useEffect(() => {
    if (isOwn) load()
  }, [isOwn, load])
  const given = source?.jobs
  useEffect(() => {
    if (given) setOverride({})
  }, [given])
  const changed = useCallback(() => {
    load()
    reloadRuns()
  }, [load, reloadRuns])

  // The optimistic pause/resume state shows at once, until fresh data replaces it.
  const eff = useMemo(() => (jobs ?? []).map((j) => ({ ...j, enabled: override[jobKey(j)] ?? j.enabled })), [jobs, override])

  const fail = (what: string, e: unknown) => setNotice({ ok: false, text: adminErrorText(e) ? t('cron.withReason', { what, why: adminErrorText(e) }) : what })
  const toggle = async (j: CronJob) => {
    const k = jobKey(j)
    const next = !j.enabled
    setNotice(null)
    setOverride((o) => ({ ...o, [k]: next }))
    try {
      await (next ? window.nisso.cronResume(j.id, j.profile) : window.nisso.cronPause(j.id, j.profile))
      changed()
    } catch (e) {
      setOverride((o) => ({ ...o, [k]: !next }))
      fail(next ? t('cron.err.resume') : t('cron.err.pause'), e)
    }
  }
  const trigger = async (j: CronJob) => {
    setNotice(null)
    try {
      await window.nisso.cronTrigger(j.id, j.profile)
      setNotice({ ok: true, text: t('cron.started') })
      changed()
    } catch (e) {
      fail(t('cron.err.trigger'), e)
    }
  }
  /**
   * To the other machine. Its state is never assumed from here: the list is read again (two moves at once: the one that
   * lost is gone from it), and while a move is on its way it is read again every MOVE_POLL_MS until it is taken over.
   */
  const move = async (j: CronJob, to: 'mac' | 'vps') => {
    setNotice(null)
    try {
      await window.nisso.cronMove(j.id, to, j.profile)
      setNotice({ ok: true, text: t('cron.moved') })
    } catch (e) {
      fail(t('cron.err.move'), e)
    }
    changed()
  }
  const isMoving = (jobs ?? []).some((j) => j.moving)
  useEffect(() => {
    if (!isMoving) return
    const timer = setTimeout(load, MOVE_POLL_MS)
    return () => clearTimeout(timer)
  }, [isMoving, jobs, load])
  /** True when the job is gone. */
  const remove = async (j: CronJob): Promise<boolean> => {
    setNotice(null)
    try {
      await window.nisso.cronDelete(j.id, j.profile)
      changed()
      return true
    } catch (e) {
      fail(t('cron.err.delete'), e)
      return false
    }
  }
  /** `loaded`: the list was read at least once. `jobs` carry the optimistic switch state. */
  return { jobs: eff, loaded: jobs !== null, runs, now, error, notice, setNotice, changed, toggle, trigger, move, remove }
}
