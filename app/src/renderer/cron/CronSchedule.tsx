import { MoreHorizontal, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useT } from '../i18n/I18nProvider'
import { choiceNow, ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects } from '../projects/useProjects'
import { BotPicker } from './BotPicker'
import { CronCalendar } from './CronCalendar'
import { CronDetailPanel } from './CronDetailPanel'
import { CronDialog } from './CronDialog'
import { matchesFilter, takeCronFilter, takeCronJob } from './cronUtil'
import { botLabel, CronList, jobKey } from './CronList'
import { RunsView } from './RunsView'
import type { RunItem, RunsFilter } from './runsData'
import { useCronJobs } from './useCronJobs'
import './cronSchedule.css'

export type ScheduleView = 'list' | 'calendar'
const isView = (v: string | null): v is ScheduleView => v === 'list' || v === 'calendar'
const VIEW_KEY = 'nisso.cron.view'
/** A project's page remembers its own. */
const SCOPE_VIEW_KEY = 'nisso.project.cron.view'
const readView = (key: string): ScheduleView => {
  try {
    const v = localStorage.getItem(key)
    return isView(v) ? v : 'list'
  } catch {
    return 'list'
  }
}

/** The ⋯ menu of the header: Pause all (list only) and the Failed filter toggle. */
function MoreMenu({ canPauseAll, enabledCount, onlyBad, onPauseAll, onToggleBad }: {
  canPauseAll: boolean
  enabledCount: number
  onlyBad: boolean
  onPauseAll(): void
  onToggleBad(): void
}) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className="cs-pop-root" ref={root}>
      <button type="button" className="cs-ico" aria-label={t('cron.more')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="cs-pop right" role="menu" aria-label={t('cron.more')}>
          <button type="button" role="menuitem" className="cs-mi" onClick={() => { setOpen(false); onToggleBad() }}>{onlyBad ? t('cron.menu.showAll') : t('cron.menu.onlyBad')}</button>
          {canPauseAll && (
            <button type="button" role="menuitem" className="cs-mi" disabled={enabledCount === 0} onClick={() => { setOpen(false); onPauseAll() }}>{t('cron.menu.pauseAll')}</button>
          )}
        </div>
      )}
    </div>
  )
}

/** The jobs of one project, as its page has them: without the title and the button for a new one. */
export interface CronScope {
  jobs: CronJob[] | null
  reload(): void
}

/** "Scheduled jobs": bot-grouped list or week/day calendar, with a detail panel for the picked job. */
export function CronSchedule({ scope }: { scope?: CronScope } = {}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const viewKey = scope ? SCOPE_VIEW_KEY : VIEW_KEY
  const [view, setViewState] = useState<ScheduleView>(() => readView(viewKey))
  const [pickedBot, setBot] = useState('')
  // The Home's failed-jobs link preselects "Failed" (one-shot).
  const [onlyBad, setOnlyBad] = useState(() => !scope && takeCronFilter() === 'bad')
  // A card of a chat asks for one job (one-shot).
  const [selected, setSelected] = useState<string | null>(() => {
    const job = scope ? null : takeCronJob()
    return job && jobKey(job)
  })
  const [dialog, setDialog] = useState<{ job?: CronJob } | null>(null)
  const [pauseAll, setPauseAll] = useState(false)
  const [runsView, setRunsView] = useState<RunsFilter | null>(null)
  const source = scope && { ...scope, needsRuns: view === 'calendar' || !!runsView || !!selected }
  const { jobs: every, loaded, runs, now, error, notice, setNotice, changed, toggle, trigger, move, remove } = useCronJobs(source)

  const setView = (v: ScheduleView) => {
    setViewState(v)
    try {
      localStorage.setItem(viewKey, v)
    } catch {
      /* not remembered */
    }
  }

  const all = useProjects()
  const hasProjects = all.enabled && !scope
  const [project, setProject] = useState<ProjectChoice>('all')
  const isChosen = useProjectChoice(scope ? 'all' : project)
  const projectNow = choiceNow(project, all)
  const eff = hasProjects ? every.filter((j) => isChosen(all.jobIn(j.profile, j.id))) : every
  const botsBy = new Map<string, { id: string; label: string; count: number }>()
  for (const j of eff) botsBy.set(j.profile, { id: j.profile, label: botLabel(j), count: (botsBy.get(j.profile)?.count ?? 0) + 1 })
  const bots = [...botsBy.values()].sort((a, b) => a.label.localeCompare(b.label, lang))
  // The picked one may have no job in this project.
  const bot = hasProjects && !bots.some((b) => b.id === pickedBot) ? '' : pickedBot
  const shown = eff.filter((j) => (!bot || j.profile === bot) && (!onlyBad || matchesFilter(j, 'bad')))
  const selectedJob = selected ? (every.find((j) => jobKey(j) === selected) ?? null) : null

  const pauseEverything = async () => {
    setPauseAll(false)
    setNotice(null)
    const targets = shown.filter((j) => j.enabled)
    const results = await Promise.allSettled(targets.map((j) => window.nisso.cronPause(j.id, j.profile)))
    const bad = results.filter((r) => r.status === 'rejected').length
    if (bad) setNotice({ ok: false, text: t('cron.err.pauseSome', { count: bad }) })
    changed()
  }

  const closePanel = useCallback(() => setSelected(null), [])
  const openRun = (r: RunItem) => setRunsView({ jobId: r.jobId, profile: r.profile, runId: r.id })
  const enabledCount = shown.filter((j) => j.enabled).length

  const picker = <BotPicker bots={bots} total={eff.length} value={bot} onChange={setBot} />
  const header = (
    <header className={hasProjects ? 'cs-head has-projects' : 'cs-head'}>
      {scope ? picker : <h1>{t('cron.schedule.title')}</h1>}
      <span className="cs-grow" />
      {!scope && <ProjectFilter value={project} onChange={setProject} />}
      {!scope && picker}
      <div className="cs-seg" role="group" aria-label={t('cron.schedule.view')}>
        <button type="button" aria-pressed={!runsView && view === 'list'} onClick={() => { setRunsView(null); setView('list') }}>{t('cron.schedule.list')}</button>
        <button type="button" aria-pressed={!runsView && view === 'calendar'} onClick={() => { setRunsView(null); setView('calendar') }}>{t('cron.schedule.calendar')}</button>
        <button type="button" aria-pressed={!!runsView} onClick={() => { setSelected(null); setRunsView({}) }}>{t('cron.runs.title')}</button>
      </div>
      {!scope && (
        <button type="button" className="btn" onClick={() => setDialog({})}>
          <Plus size={14} aria-hidden="true" /> {t('cron.schedule.new')}
        </button>
      )}
      {!scope && <MoreMenu canPauseAll={view === 'list' && !runsView} enabledCount={enabledCount} onlyBad={onlyBad} onPauseAll={() => setPauseAll(true)} onToggleBad={() => setOnlyBad((b) => !b)} />}
    </header>
  )
  const botJobs = eff.filter((j) => !bot || j.profile === bot)
  const botRuns = runs ? runs.filter((r) => (!bot || r.profile === bot) && (!hasProjects || isChosen(all.jobIn(r.profile, r.jobId)))) : runs

  // A page has one `main`.
  const Main = scope ? 'div' : 'main'
  return (
    <div className={scope ? 'cs-page is-scoped' : 'cs-page'}>
      <Main className="cs-main">
        <>
            <div className="cs-col cs-headcol">
              {header}
              {onlyBad && !runsView && (
                <div className="cs-chips">
                  <span className="cs-chip">
                    {t('cron.filter.bad')}
                    <button type="button" aria-label={t('cron.schedule.removeBadFilter')} onClick={() => setOnlyBad(false)}><X size={12} aria-hidden="true" /></button>
                  </span>
                </div>
              )}
              {pauseAll && (
                <div className="cs-confirm">
                  <ConfirmRow text={t('cron.schedule.confirmPause', { count: enabledCount })} onYes={() => void pauseEverything()} onNo={() => setPauseAll(false)} />
                </div>
              )}
              {hasProjects && <ProjectUnknown choice={project} of={every.map((j) => all.jobIn(j.profile, j.id))} />}
              {error && <div className="cron-error" role="alert">{error}</div>}
              {notice && <div className={`cs-note${notice.ok ? ' ok' : ' bad'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</div>}
            </div>
            {runsView && loaded ? (
              <div className="cs-scroll">
                <div className="cs-col cs-runs-col">
                  {botRuns ? (
                    <RunsView key={JSON.stringify(runsView)} jobs={botJobs} runs={botRuns} filter={runsView} now={now} onBack={() => setRunsView(null)} onChanged={changed} embedded />
                  ) : (
                    <div className="cs-hint" role="status">{t('cron.schedule.loadingRuns')}</div>
                  )}
                </div>
              </div>
            ) : !loaded ? null : every.length === 0 ? (
              <div className="cs-col"><div className="cs-hint">{t('cron.schedule.none')}</div></div>
            ) : view === 'list' ? (
              <div className={hasProjects ? 'cs-scroll has-projects' : 'cs-scroll'}>
                <div className="cs-col">
                  <CronList jobs={shown} runs={runs} now={now} selectedKey={selected} onSelect={(j) => setSelected(jobKey(j))} onToggle={(j) => void toggle(j)} flat={!!scope || hasProjects} projectOf={hasProjects ? (j) => all.byId(all.jobIn(j.profile, j.id))?.id ?? null : undefined} />
                </div>
              </div>
            ) : (
              <CronCalendar jobs={shown} runs={runs} now={now} selectedKey={selected} onSelect={(j) => setSelected(jobKey(j))} />
            )}
        </>
      </Main>
      {selectedJob && !runsView && (
        <CronDetailPanel
          job={selectedJob}
          runs={runs}
          now={now}
          notice={notice}
          onClose={closePanel}
          onToggle={(j) => void toggle(j)}
          onTrigger={(j) => void trigger(j)}
          onEdit={(j) => setDialog({ job: j })}
          onDelete={(j) => void remove(j).then((gone) => gone && setSelected(null))}
          onMove={(j, to) => move(j, to)}
          onOpenRun={openRun}
        />
      )}
      {dialog && <CronDialog job={dialog.job} projectId={projectNow && projectNow !== 'all' ? projectNow.id : undefined} onClose={() => setDialog(null)} onSaved={changed} />}
    </div>
  )
}
