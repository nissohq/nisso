import { useMemo } from 'react'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { botColor } from '../ui/botColor'
import { errorLine, jobState, scheduleText, statusLine, type JobState } from './cronText'
import { nextRunAt } from './nextRun'
import type { RunItem } from './runsData'
import './cronSchedule.css'

export const jobKey = (j: CronJob): string => `${j.profile}:${j.id}`
export const botLabel = (j: CronJob): string => j.profile_name || j.profile

const RANK: Record<JobState, number> = { failed: 0, running: 1, on: 1, paused: 2 }

interface Group {
  bot: string
  label: string
  jobs: { job: CronJob; state: JobState; next: number }[]
}

/** Cards per bot (alphabetical); inside: failed, then on, then paused, each by next run. */
export function groupJobs(jobs: CronJob[], runs: RunItem[] | null, now: number, lang: Lang = 'en'): Group[] {
  const by = new Map<string, Group>()
  for (const job of jobs) {
    const g = by.get(job.profile) ?? { bot: job.profile, label: botLabel(job), jobs: [] }
    g.jobs.push({ job, state: jobState(job, runs), next: job.enabled ? (nextRunAt(job, now) ?? Infinity) : Infinity })
    by.set(job.profile, g)
  }
  const out = [...by.values()].sort((a, b) => a.label.localeCompare(b.label, lang))
  for (const g of out) g.jobs.sort((a, b) => RANK[a.state] - RANK[b.state] || a.next - b.next || (a.job.name || a.job.id).localeCompare(b.job.name || b.job.id, lang))
  return out
}

export function CronList({ jobs, runs, now, selectedKey, onSelect, onToggle }: {
  jobs: CronJob[]
  runs: RunItem[] | null
  now: number
  selectedKey: string | null
  onSelect(job: CronJob): void
  onToggle(job: CronJob): void
}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const groups = useMemo(() => groupJobs(jobs, runs, now, lang), [jobs, runs, now, lang])
  if (groups.length === 0) return <div className="cs-hint">{t('cron.list.empty')}</div>
  return (
    <div className="cs-list">
      {groups.map((g) => (
        <section className="cs-group" key={g.bot} aria-label={g.label}>
          <div className="cs-ghead">
            <span className="cs-avatar" style={{ background: botColor(g.bot) }} aria-hidden="true">{g.label.slice(0, 1).toUpperCase()}</span>
            <b>{g.label}</b>
            <span>{t('cron.list.jobCount', { count: g.jobs.length })}</span>
          </div>
          <div className="cs-card">
            {g.jobs.map(({ job, state }) => {
              const err = errorLine(job, runs, t)
              const k = jobKey(job)
              return (
                <div className={`cs-row${selectedKey === k ? ' sel' : ''}`} key={k}>
                  <button type="button" className="cs-pick" aria-pressed={selectedKey === k} onClick={() => onSelect(job)}>
                    <span className={`cs-dot ${state}`} aria-hidden="true" />
                    <span className="cs-info">
                      <span className="cs-name">{job.name || job.id}</span>
                      <span className="cs-when">{scheduleText(job, t, lang)}</span>
                      <span className="cs-status">{statusLine(job, now, t, lang)}</span>
                      {err && <span className="cs-err">{err}</span>}
                    </span>
                  </button>
                  <button type="button" role="switch" aria-checked={job.enabled} aria-label={t('cron.list.switchLabel', { name: job.name || job.id })} className={`cs-sw${job.enabled ? ' on' : ''}`} onClick={() => onToggle(job)}>
                    <i />
                  </button>
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
