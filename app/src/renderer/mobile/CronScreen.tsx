import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import { CronDetailPanel } from '../cron/CronDetailPanel'
import { CronDialog } from '../cron/CronDialog'
import { CronList } from '../cron/CronList'
import { matchesFilter, takeCronFilter, takeCronJob } from '../cron/cronUtil'
import { RunsView } from '../cron/RunsView'
import { useCronJobs } from '../cron/useCronJobs'
import { useT } from '../i18n/I18nProvider'
import { choiceNow, ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects } from '../projects/useProjects'
import '../cron/cronSchedule.css'
import { BackBar } from './BackBar'
import { goBack, pushRoute, replaceRoute, type MobileRoute } from './routes'

/** `#/more/cron` the jobs, `…/job/<bot>/<id>` one job, `…/runs` every run, `…/runs/<id>` one run. */
export type CronPlace = { at: 'jobs' } | { at: 'job'; profile: string; id: string } | { at: 'runs' } | { at: 'run'; id: string }

export function cronPlace(path: string[] = []): CronPlace {
  if (path[0] === 'runs') return path[1] ? { at: 'run', id: path[1] } : { at: 'runs' }
  if (path[0] === 'job' && path[1] && path[2]) return { at: 'job', profile: path[1], id: path[2] }
  return { at: 'jobs' }
}

export function cronRoute(p: CronPlace): MobileRoute {
  const path = p.at === 'jobs' ? undefined : p.at === 'job' ? ['job', p.profile, p.id] : p.at === 'runs' ? ['runs'] : ['runs', p.id]
  return { tab: 'more', section: 'cron', ...(path && { path }) }
}

const go = (p: CronPlace) => pushRoute(cronRoute(p))
/** Jobs and Runs are two views of one screen: switching adds no step to go back through. */
const replace = (p: CronPlace) => replaceRoute(cronRoute(p))

/** Scheduled jobs on the phone: the Mac's list, one job and one run each on a screen of its own. */
export function CronScreen({ path }: { path?: string[] }) {
  const { t } = useT()
  const place = cronPlace(path)
  const cron = useCronJobs()
  const [dialog, setDialog] = useState<{ job?: CronJob } | null>(null)
  // Home's failed-jobs link asks for the failed ones (once).
  const [onlyBad, setOnlyBad] = useState(() => takeCronFilter() === 'bad')
  // A card of a chat asks for one job (once); going back leads to the list.
  useEffect(() => {
    const job = takeCronJob()
    if (job) go({ at: 'job', ...job })
  }, [])
  const { jobs, loaded, runs, now, error, notice } = cron
  const projects = useProjects()
  const [project, setProject] = useState<ProjectChoice>('all')
  const isChosen = useProjectChoice(project)
  const projectNow = choiceNow(project, projects)

  const note = notice && <div className={`cs-note${notice.ok ? ' ok' : ' bad'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</div>
  // A new one goes into the project that the list is narrowed to, as on the computer.
  const editor = dialog && <CronDialog job={dialog.job} projectId={!dialog.job && projectNow && projectNow !== 'all' ? projectNow.id : undefined} onClose={() => setDialog(null)} onSaved={cron.changed} />

  if (place.at === 'job') {
    const job = jobs.find((j) => j.id === place.id && j.profile === place.profile)
    const back = () => goBack(cronRoute({ at: 'jobs' }))
    return (
      <div className="m-cron">
        <BackBar label={t('cron.schedule.title')} onBack={back} />
        {error && <div className="cron-error" role="alert">{error}</div>}
        {job ? (
          <CronDetailPanel
            job={job}
            runs={runs}
            now={now}
            notice={notice}
            onClose={back}
            onToggle={(j) => void cron.toggle(j)}
            onTrigger={(j) => void cron.trigger(j)}
            onEdit={(j) => setDialog({ job: j })}
            onDelete={(j) => void cron.remove(j).then((gone) => gone && back())}
            onMove={(j, to) => cron.move(j, to)}
            onOpenRun={(r) => go({ at: 'run', id: r.id })}
          />
        ) : (
          loaded && <p className="m-muted">{t('mobile.inbox.notFound')}</p>
        )}
        {editor}
      </div>
    )
  }

  const onRuns = place.at !== 'jobs'
  const inChosen = (profile: string, id: string): boolean => !projects.enabled || isChosen(projects.jobIn(profile, id))
  const shown = jobs.filter((j) => inChosen(j.profile, j.id))
  const shownRuns = runs && projects.enabled ? runs.filter((r) => inChosen(r.profile, r.jobId)) : runs
  const bad = shown.filter((j) => matchesFilter(j, 'bad')).length
  // The filter is dropped when nothing is failed any more, so the list never looks empty without a reason.
  const filtered = onlyBad && bad > 0
  const badChip = bad > 0 && (
    <button type="button" className="m-chip m-chip-bad" aria-pressed={filtered} onClick={() => setOnlyBad(!filtered)}>
      {t('cron.filter.bad')} <span>{bad}</span>
    </button>
  )
  return (
    <div className="m-cron">
      {place.at === 'run' ? (
        <BackBar label={t('cron.runs.title')} onBack={() => goBack(cronRoute({ at: 'runs' }))} />
      ) : (
        <>
          <BackBar label={t('mobile.back')} title={t('cron.schedule.title')} onBack={() => goBack({ tab: 'more' })}>
            <button type="button" className="m-bar-btn" aria-label={t('pages.cron.new')} onClick={() => setDialog({})}>
              <Plus size={22} strokeWidth={1.9} aria-hidden="true" />
            </button>
          </BackBar>
          <div className="m-seg" role="tablist" aria-label={t('cron.schedule.view')}>
            <button type="button" role="tab" className="m-seg-btn" aria-selected={!onRuns} onClick={() => onRuns && replace({ at: 'jobs' })}>{t('cron.schedule.list')}</button>
            <button type="button" role="tab" className="m-seg-btn" aria-selected={onRuns} onClick={() => !onRuns && replace({ at: 'runs' })}>{t('cron.runs.title')}</button>
          </div>
        </>
      )}
      {projects.enabled && loaded && jobs.length > 0 && (
        <>
          <div className="m-filters">
            <ProjectFilter value={project} onChange={setProject} />
            {!onRuns && badChip}
          </div>
          <ProjectUnknown choice={project} of={jobs.map((j) => projects.jobIn(j.profile, j.id))} />
        </>
      )}
      {error && <div className="cron-error" role="alert">{error}</div>}
      {onRuns ? (
        loaded && shownRuns ? (
          <RunsView jobs={shown} runs={shownRuns} filter={{}} now={now} onBack={() => {}} onChanged={cron.changed} embedded compact openRunId={place.at === 'run' ? place.id : null} onOpenRun={(id) => go({ at: 'run', id })} />
        ) : (
          !error && <div className="cs-hint" role="status">{t('cron.schedule.loadingRuns')}</div>
        )
      ) : !loaded ? (
        !error && <p className="m-muted">{t('common.loading')}</p>
      ) : jobs.length === 0 ? (
        <div className="cs-hint">{t('cron.schedule.none')}</div>
      ) : (
        <>
          {!projects.enabled && badChip}
          {note}
          <CronList
            jobs={filtered ? shown.filter((j) => matchesFilter(j, 'bad')) : shown}
            runs={runs}
            now={now}
            selectedKey={null}
            onSelect={(j) => go({ at: 'job', profile: j.profile, id: j.id })}
            onToggle={(j) => void cron.toggle(j)}
            projectOf={projects.enabled ? (j) => projects.byId(projects.jobIn(j.profile, j.id))?.id ?? null : undefined}
          />
        </>
      )}
      {editor}
    </div>
  )
}
