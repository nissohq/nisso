import { useMemo } from 'react'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { BotAvatar } from '../bots/BotAvatar'
import { useT } from '../i18n/I18nProvider'
import { ProjectTag } from '../projects/ProjectTag'
import { botColor } from '../ui/botColor'
import { errorLine, jobState, machineText, scheduleText, statusLine, type JobState } from './cronText'
import { nextRunAt } from './nextRun'
import type { RunItem } from './runsData'
import './cronSchedule.css'

export const jobKey = (j: Pick<CronJob, 'id' | 'profile'>): string => `${j.profile}:${j.id}`
export const botLabel = (j: CronJob): string => j.profile_name || j.profile

const RANK: Record<JobState, number> = { failed: 0, running: 1, on: 1, paused: 2 }

interface Group {
  bot: string
  label: string
  jobs: { job: CronJob; state: JobState; next: number }[]
}

/** Failed, then on, then paused, each by next run. */
const byNeed = (lang: Lang) => (a: Group['jobs'][number], b: Group['jobs'][number]): number =>
  RANK[a.state] - RANK[b.state] || (a.next === b.next ? 0 : a.next - b.next) || (a.job.name || a.job.id).localeCompare(b.job.name || b.job.id, lang)

/** Cards per bot (alphabetical); inside: failed, then on, then paused, each by next run. */
export function groupJobs(jobs: CronJob[], runs: RunItem[] | null, now: number, lang: Lang = 'en'): Group[] {
  const by = new Map<string, Group>()
  for (const job of jobs) {
    const g = by.get(job.profile) ?? { bot: job.profile, label: botLabel(job), jobs: [] }
    g.jobs.push({ job, state: jobState(job, runs), next: job.enabled ? (nextRunAt(job, now) ?? Infinity) : Infinity })
    by.set(job.profile, g)
  }
  const out = [...by.values()].sort((a, b) => a.label.localeCompare(b.label, lang))
  for (const g of out) g.jobs.sort(byNeed(lang))
  return out
}

export function CronList({ jobs, runs, now, selectedKey, onSelect, onToggle, flat = false, projectOf }: {
  jobs: CronJob[]
  runs: RunItem[] | null
  now: number
  selectedKey: string | null
  onSelect(job: CronJob): void
  onToggle(job: CronJob): void
  /** Not by bot: every job has its own card, with the picture of its bot. */
  flat?: boolean
  /** Shows the project of a job that has one. */
  projectOf?: (job: CronJob) => string | null
}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const groups = useMemo(() => groupJobs(jobs, runs, now, lang), [jobs, runs, now, lang])
  const row = ({ job, state }: Group['jobs'][number]) => {
    const err = errorLine(job, runs, t)
    const k = jobKey(job)
    const project = projectOf?.(job)
    const name = <span className="cs-name">{job.name || job.id}</span>
    const where = machineText(job, t)
    return (
      <div className={`cs-row${selectedKey === k ? ' sel' : ''}`} key={k}>
        <button type="button" className="cs-pick" aria-pressed={selectedKey === k} onClick={() => onSelect(job)}>
          <span className={`cs-dot ${state}`} aria-hidden="true" />
          <span className="cs-info">
            {project ? (
              <span className="cs-title">
                {name}
                <ProjectTag id={project} />
              </span>
            ) : (
              name
            )}
            <span className="cs-when">{scheduleText(job, t, lang)}</span>
            <span className="cs-status">{statusLine(job, now, t, lang)}</span>
            {where && <span className={`cs-where${job.moving ? ' moving' : ''}`}>{where}</span>}
            {err && <span className="cs-err">{err}</span>}
          </span>
        </button>
        {flat && (
          <span title={botLabel(job)}>
            <BotAvatar profile={job.profile} label={botLabel(job)} size={22} />
          </span>
        )}
        <button type="button" role="switch" aria-checked={job.enabled} aria-label={t('cron.list.switchLabel', { name: job.name || job.id })} className={`cs-sw${job.enabled ? ' on' : ''}`} onClick={() => onToggle(job)}>
          <i />
        </button>
      </div>
    )
  }
  if (groups.length === 0) return <div className="cs-hint">{t('cron.list.empty')}</div>
  if (flat)
    return (
      <div className="cs-list">
        {groups.flatMap((g) => g.jobs).sort(byNeed(lang)).map((j) => (
          <div className="cs-card" key={jobKey(j.job)}>{row(j)}</div>
        ))}
      </div>
    )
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
            {g.jobs.map(row)}
          </div>
        </section>
      ))}
    </div>
  )
}
