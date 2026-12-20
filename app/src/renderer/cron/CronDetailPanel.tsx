import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useT } from '../i18n/I18nProvider'
import { botColor } from '../ui/botColor'
import { botLabel } from './CronList'
import { errorLine, jobState, machineText, moveLabelKey, moveTarget, scheduleText, whenText } from './cronText'
import { clockOf, durationText, longDate, startOfDay, weekdayOf } from './dateLabels'
import { nextRunAt } from './nextRun'
import type { RunItem } from './runsData'
import './cronSchedule.css'

const RUNS_SHOWN = 6

/** "tomorrow (Thursday) at 9:00", otherwise the long date. */
function nextText(at: number, now: number, t: TFunction, lang: Lang): string {
  const day = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000)
  const time = clockOf(at, lang)
  if (day === 0) return t('cron.when.today', { time })
  if (day === 1) return t('cron.panel.tomorrowAt', { weekday: weekdayOf(at, lang), time })
  return t('cron.when.dateAt', { date: longDate(at, lang), time })
}

export function CronDetailPanel({ job, runs, now, onClose, onToggle, onTrigger, onEdit, onDelete, onMove, onOpenRun, notice }: {
  job: CronJob
  runs: RunItem[] | null
  now: number
  onClose(): void
  onToggle(job: CronJob): void
  onTrigger(job: CronJob): void
  onEdit(job: CronJob): void
  onDelete(job: CronJob): void
  /** To the other machine; shown only with two machines and no move on its way. Off until the promise settles. */
  onMove?(job: CronJob, to: 'mac' | 'vps'): void | Promise<unknown>
  onOpenRun(run: RunItem): void
  notice?: { ok: boolean; text: string } | null
}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [confirm, setConfirm] = useState(false)
  const [moving, setMoving] = useState(false)
  useEffect(() => setConfirm(false), [job.id, job.profile])
  useEffect(() => setMoving(false), [job.id, job.profile])
  const move = (to: 'mac' | 'vps') => {
    if (moving || !onMove) return
    setMoving(true)
    void Promise.resolve(onMove(job, to)).finally(() => setMoving(false))
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // a dialog or the palette above the panel owns its own Esc
      if (e.key === 'Escape' && !e.defaultPrevented && !(e.target as Element | null)?.closest?.('[role="dialog"]')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const mine = (runs ?? []).filter((r) => r.jobId === job.id && r.profile === job.profile).sort((a, b) => b.at - a.at).slice(0, RUNS_SHOWN)
  const next = job.enabled ? nextRunAt(job, now) : null
  const state = jobState(job, runs)
  const err = errorLine(job, runs, t)
  const label = botLabel(job)
  const where = machineText(job, t)
  const to = onMove ? moveTarget(job) : null
  return (
    <section className="cs-panel" aria-label={t('cron.panel.label')}>
      <div className="cs-bar">
        <button type="button" className="cs-ico" aria-label={t('common.close')} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="cs-phead">
        <span className="cs-avatar big" style={{ background: botColor(job.profile) }} aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span>
        <div className="cs-ptitle">
          <b>{job.name || job.id}</b>
          <span>{[label, scheduleText(job, t, lang), where].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      <div className="cs-pbtns">
        <button type="button" className="btn" onClick={() => onTrigger(job)}>{t('cron.action.runNow')}</button>
        <button type="button" className="cs-btn" onClick={() => onToggle(job)}>{job.enabled ? t('cron.action.pause') : t('cron.action.resume')}</button>
        <button type="button" className="cs-btn" onClick={() => onEdit(job)}>{t('cron.action.edit')}</button>
        {to && <button type="button" className="cs-btn" disabled={moving} onClick={() => move(to)}>{t(moveLabelKey(to))}</button>}
        <button type="button" className="cs-btn bad" onClick={() => setConfirm(true)}>{t('common.delete')}</button>
      </div>
      {confirm && (
        <ConfirmRow
          text={t('cron.confirmDelete', { name: job.name || job.id })}
          onYes={() => {
            setConfirm(false)
            onDelete(job)
          }}
          onNo={() => setConfirm(false)}
        />
      )}
      {notice && <div className={`cs-note${notice.ok ? ' ok' : ' bad'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</div>}
      {err && <div className="cs-err">{err}</div>}
      <div className="cs-next">
        <span>{t('cron.panel.nextRun')}</span>
        <b>{job.enabled ? (next ? nextText(next, now, t, lang) : '—') : t('cron.panel.paused')}</b>
      </div>
      <div className="cs-sub">{t('cron.panel.recentRuns')}</div>
      {runs === null ? (
        <div className="cs-hint">{t('common.loading')}</div>
      ) : mine.length === 0 ? (
        <div className="cs-hint">{state === 'running' ? t('cron.panel.runningNow') : t('cron.panel.neverRan')}</div>
      ) : (
        <ol className="cs-runs">
          {mine.map((r) => (
            <li key={r.id}>
              <button type="button" className="cs-run" onClick={() => onOpenRun(r)}>
                <span className={`cs-rg ${r.status}`} aria-hidden="true">{r.status === 'bad' ? '✗' : r.status === 'live' ? '●' : '✓'}</span>
                <span className="cs-rt">
                  {r.status === 'bad'
                    ? t('cron.panel.runFailed', { why: (r.error ?? '').split('\n')[0] || t('cron.panel.unknown') })
                    : r.status === 'live'
                      ? t('cron.panel.runLive')
                      : r.end && r.end > r.at
                        ? t('cron.panel.runOkIn', { duration: durationText(r.end - r.at, t) })
                        : t('cron.panel.runOk')}
                </span>
                <span className="cs-rd">{whenText(r.at, now, t, lang)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
