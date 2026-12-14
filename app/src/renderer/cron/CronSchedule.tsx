import { MoreHorizontal, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useT } from '../i18n/I18nProvider'
import { BotPicker } from './BotPicker'
import { CronCalendar } from './CronCalendar'
import { CronDetailPanel } from './CronDetailPanel'
import { CronDialog } from './CronDialog'
import { matchesFilter, takeCronFilter } from './cronUtil'
import { botLabel, CronList, jobKey } from './CronList'
import { RunsView } from './RunsView'
import type { RunItem, RunsFilter } from './runsData'
import { useCronJobs } from './useCronJobs'
import './cronSchedule.css'

export type ScheduleView = 'list' | 'calendar'
const isView = (v: string | null): v is ScheduleView => v === 'list' || v === 'calendar'
const VIEW_KEY = 'nisso.cron.view'
const readView = (): ScheduleView => {
  try {
    const v = localStorage.getItem(VIEW_KEY)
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

/** "Scheduled jobs": bot-grouped list or week/day calendar, with a detail panel for the picked job. */
export function CronSchedule() {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const { jobs: eff, loaded, runs, now, error, notice, setNotice, changed, toggle, trigger, remove } = useCronJobs()
  const [view, setViewState] = useState<ScheduleView>(readView)
  const [bot, setBot] = useState('')
  // The Home's failed-jobs link preselects "Failed" (one-shot).
  const [onlyBad, setOnlyBad] = useState(() => takeCronFilter() === 'bad')
  const [selected, setSelected] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ job?: CronJob } | null>(null)
  const [pauseAll, setPauseAll] = useState(false)
  const [runsView, setRunsView] = useState<RunsFilter | null>(null)

  const setView = (v: ScheduleView) => {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* not remembered */
    }
  }

  const bots = useMemo(() => {
    const by = new Map<string, { id: string; label: string; count: number }>()
    for (const j of eff) by.set(j.profile, { id: j.profile, label: botLabel(j), count: (by.get(j.profile)?.count ?? 0) + 1 })
    return [...by.values()].sort((a, b) => a.label.localeCompare(b.label, lang))
  }, [eff, lang])
  const shown = eff.filter((j) => (!bot || j.profile === bot) && (!onlyBad || matchesFilter(j, 'bad')))
  const selectedJob = selected ? (eff.find((j) => jobKey(j) === selected) ?? null) : null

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

  const header = (
    <header className="cs-head">
      <h1>{t('cron.schedule.title')}</h1>
      <span className="cs-grow" />
      <BotPicker bots={bots} total={eff.length} value={bot} onChange={setBot} />
      <div className="cs-seg" role="group" aria-label={t('cron.schedule.view')}>
        <button type="button" aria-pressed={!runsView && view === 'list'} onClick={() => { setRunsView(null); setView('list') }}>{t('cron.schedule.list')}</button>
        <button type="button" aria-pressed={!runsView && view === 'calendar'} onClick={() => { setRunsView(null); setView('calendar') }}>{t('cron.schedule.calendar')}</button>
        <button type="button" aria-pressed={!!runsView} onClick={() => { setSelected(null); setRunsView({}) }}>{t('cron.runs.title')}</button>
      </div>
      <button type="button" className="btn" onClick={() => setDialog({})}>
        <Plus size={14} aria-hidden="true" /> {t('cron.schedule.new')}
      </button>
      <MoreMenu canPauseAll={view === 'list' && !runsView} enabledCount={enabledCount} onlyBad={onlyBad} onPauseAll={() => setPauseAll(true)} onToggleBad={() => setOnlyBad((b) => !b)} />
    </header>
  )
  const botJobs = eff.filter((j) => !bot || j.profile === bot)
  const botRuns = runs ? runs.filter((r) => !bot || r.profile === bot) : runs

  return (
    <div className="cs-page">
      <main className="cs-main">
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
            ) : !loaded ? null : eff.length === 0 ? (
              <div className="cs-col"><div className="cs-hint">{t('cron.schedule.none')}</div></div>
            ) : view === 'list' ? (
              <div className="cs-scroll">
                <div className="cs-col">
                  <CronList jobs={shown} runs={runs} now={now} selectedKey={selected} onSelect={(j) => setSelected(jobKey(j))} onToggle={(j) => void toggle(j)} />
                </div>
              </div>
            ) : (
              <CronCalendar jobs={shown} runs={runs} now={now} selectedKey={selected} onSelect={(j) => setSelected(jobKey(j))} />
            )}
        </>
      </main>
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
          onOpenRun={openRun}
        />
      )}
      {dialog && <CronDialog job={dialog.job} onClose={() => setDialog(null)} onSaved={changed} />}
    </div>
  )
}
