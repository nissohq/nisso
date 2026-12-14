import { ChatView } from '../chat/ChatView'
import { Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { TFunction } from 'i18next'
import { adminErrorText } from '../../shared/admin'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { formatTimeSeconds } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { Markdown } from '../ui/Markdown'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { botColor } from '../ui/botColor'
import { botLabel } from './CronList'
import { addDays, dayLabel, durationText, hhmm, longDate, startOfDay } from './dateLabels'
import type { RunItem, RunsFilter } from './runsData'
import './cron.css'

type Status = 'all' | 'ok' | 'bad' | 'live'
const PAGE = 50
const jobKey = (profile: string, id: string) => `${profile}:${id}`

const dayAgo = (at: number, now: number): number => Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000)

function groupLabel(at: number, now: number, t: TFunction, lang: Lang): string {
  const diff = dayAgo(at, now)
  if (diff === 0) return t('cron.runs.today')
  if (diff === 1) return t('cron.runs.yesterday')
  return longDate(at, lang)
}

const statusText = (s: RunItem['status'], t: TFunction) => (s === 'bad' ? t('cron.runs.failed') : s === 'live' ? t('cron.runs.live') : t('cron.runs.ok'))

function whenFull(r: RunItem, now: number, t: TFunction, lang: Lang): string {
  const clock = (x: number) => formatTimeSeconds(new Date(x), lang)
  const time = `${clock(r.at)}${r.end ? ` – ${clock(r.end)}` : ''}`
  const diff = dayAgo(r.at, now)
  if (diff === 0) return t('cron.when.today', { time })
  if (diff === 1) return t('cron.when.yesterday', { time })
  return t('cron.when.dateAt', { date: dayLabel(r.at, t, lang), time })
}

export function RunsView({ jobs, runs, filter, now = Date.now(), onBack, onChanged, embedded, compact, openRunId, onOpenRun }: {
  jobs: CronJob[]
  runs: RunItem[]
  filter: RunsFilter
  now?: number
  onBack(): void
  onChanged?(): void
  /** Shown as the Cron page's "Runs" tab: no own breadcrumb. */
  embedded?: boolean
  /** Phone: the list and a run are separate full-width screens, with a "Runs" back control. */
  compact?: boolean
  /**
   * Compact only, controlled: the open run (null = the list) lives outside (the phone's hash) with its back
   * control, and `onOpenRun` opens one, so history back and reload follow the run view.
   */
  openRunId?: string | null
  onOpenRun?(id: string): void
}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const host = useOptionalPaneHost()
  const [status, setStatus] = useState<Status>(filter.onlyFailed ? 'bad' : 'all')
  const [query, setQuery] = useState('')
  const [jobSel, setJobSel] = useState(filter.jobId ? jobKey(filter.profile ?? '', filter.jobId) : '')
  const [period, setPeriod] = useState<'7' | '30' | 'all'>('all')
  const [day, setDay] = useState<number | undefined>(filter.day)
  const [shown, setShown] = useState(PAGE)
  const controlled = !!compact && !!onOpenRun
  const [sel, setSel] = useState<string | null>(filter.runId ?? openRunId ?? null)
  const [detailState, setDetail] = useState(!!filter.runId)
  const detail = controlled ? !!openRunId : detailState
  useEffect(() => {
    if (controlled && openRunId) setSel(openRunId)
  }, [controlled, openRunId])
  const [seg, setSeg] = useState<'msgs' | 'out' | 'log'>('out')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return
      // From a run Esc returns to the list, from the list it leaves the view.
      if (detail && !controlled) setDetail(false)
      else if (!detail) onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onBack, detail, controlled])

  // profile may be unknown when the filter only carries a jobId
  const jobSelKey = useMemo(() => {
    if (!filter.jobId || filter.profile !== undefined) return jobSel
    const j = jobs.find((x) => x.id === filter.jobId)
    return j ? jobKey(j.profile, j.id) : jobSel
  }, [jobSel, filter.jobId, filter.profile, jobs])

  const base = useMemo(() => {
    const q = query.trim().toLowerCase()
    const from = period === 'all' ? 0 : addDays(startOfDay(now), -Number(period) + 1)
    return runs.filter((r) => {
      if (jobSelKey && jobKey(r.profile, r.jobId) !== jobSelKey) return false
      if (day !== undefined && startOfDay(r.at) !== day) return false
      if (day === undefined && r.at < from) return false
      if (q && !`${r.preview}\n${r.error ?? ''}`.toLowerCase().includes(q)) return false
      return true
    })
  }, [runs, jobSelKey, day, period, query, now])

  const counts = useMemo(() => ({
    all: base.length,
    ok: base.filter((r) => r.status === 'ok').length,
    bad: base.filter((r) => r.status === 'bad').length,
    live: base.filter((r) => r.status === 'live').length
  }), [base])
  const list = useMemo(() => (status === 'all' ? base : base.filter((r) => r.status === status)), [base, status])

  const idx = Math.max(0, list.findIndex((r) => r.id === sel))
  // A run named by the address that is not here (deleted, filtered out) must not show another one in its place.
  const cur: RunItem | undefined = controlled && detail && !list.some((r) => r.id === sel) ? undefined : list[idx]
  // A run with a session opens on its messages; output-only runs on the result.
  const curKey = cur ? `${cur.profile}:${cur.id}` : ''
  useEffect(() => {
    setSeg(cur?.sessionId ? 'msgs' : 'out')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curKey])
  // keep the selected run visible when paging
  const visibleN = Math.max(shown, idx + 1)
  const visible = list.slice(0, visibleN)

  const groups: { label: string; items: RunItem[] }[] = []
  for (const r of visible) {
    const label = groupLabel(r.at, now, t, lang)
    const g = groups[groups.length - 1]
    if (g && g.label === label) g.items.push(r)
    else groups.push({ label, items: [r] })
  }
  const dayTotals = (label: string) => list.filter((r) => groupLabel(r.at, now, t, lang) === label).length

  const go = (delta: number) => {
    const n = list[idx + delta]
    if (n) setSel(n.id)
  }
  const rerun = (r: RunItem) => {
    setNote(null)
    Promise.resolve()
      .then(() => window.nisso.cronTrigger(r.jobId, r.profile))
      .then(() => {
        setNote({ ok: true, text: t('cron.started') })
        onChanged?.()
      })
      .catch((e) => setNote({ ok: false, text: adminErrorText(e) ? t('cron.withReason', { what: t('cron.err.trigger'), why: adminErrorText(e) }) : t('cron.err.trigger') }))
  }
  const chat = (r: RunItem) => {
    if (r.sessionId && host) host.open({ kind: 'chat', sessionId: r.sessionId, profile: r.profile, title: r.jobName })
  }

  const meta: { k: string; v: string }[] = []
  if (cur) {
    if (cur.end && cur.end > cur.at) meta.push({ k: t('cron.runs.metaDuration'), v: durationText(cur.end - cur.at, t, true) })
    const m = cur.raw.model
    if (typeof m === 'string' && m) meta.push({ k: t('cron.runs.metaModel'), v: m })
    const tc = cur.raw.tool_call_count ?? cur.raw.tool_calls
    if (typeof tc === 'number') meta.push({ k: t('cron.runs.metaToolCalls'), v: String(tc) })
  }
  const botName = (profile: string) => {
    const j = jobs.find((x) => x.profile === profile)
    return j ? botLabel(j) : profile
  }
  const totalBad = runs.filter((r) => r.status === 'bad').length

  return (
    <div className={`${embedded ? 'rv rv-embedded' : 'cron-page rv'}${compact ? ' rv-compact' : ''}`}>
      {!detail && (
      <header className="rv-head">
        {!embedded && (
          <nav aria-label={t('cron.runs.breadcrumb')} className="rv-crumb">
            <button type="button" onClick={onBack}>{t('cron.runs.cron')}</button>
            <span aria-hidden="true">/</span>
            <span className="page-title">{t('cron.runs.title')}</span>
          </nav>
        )}
        {!compact && <span className="cron-chip">{t('cron.runs.count', { count: runs.length })}</span>}
        {!compact && totalBad > 0 && <span className="cron-chip"><i className="rv-bad" aria-hidden="true" />{t('cron.runs.failedCount', { count: totalBad })}</span>}
        <div className="rv-sel">
          <select className="cr-btn" aria-label={t('cron.runs.job')} value={jobSelKey} onChange={(e) => setJobSel(e.target.value)}>
            <option value="">{t('cron.runs.allJobs')}</option>
            {jobs.map((j) => <option key={jobKey(j.profile, j.id)} value={jobKey(j.profile, j.id)}>{j.name || j.id}</option>)}
          </select>
          <select className="cr-btn" aria-label={t('cron.runs.period')} value={period} onChange={(e) => { setPeriod(e.target.value as typeof period); setDay(undefined) }}>
            <option value="7">{t('cron.runs.last7')}</option>
            <option value="30">{t('cron.runs.last30')}</option>
            <option value="all">{t('cron.filter.all')}</option>
          </select>
        </div>
      </header>
      )}

      <div className="rv-body">
        {!detail && (
        <aside className="rv-list" aria-label={t('cron.runs.listLabel')}>
          <div className="rv-flts">
            {([['all', t('cron.filter.all')], ['ok', t('cron.runs.ok')], ['bad', t('cron.runs.failed')], ['live', t('cron.runs.live')]] as const).map(([k, l]) => (
              <button key={k} type="button" className={`rv-flt${status === k ? ' on' : ''}`} onClick={() => setStatus(k)}>
                {l} <span>{counts[k]}</span>
              </button>
            ))}
          </div>
          {day !== undefined && (
            <button type="button" className="rv-dayf" onClick={() => setDay(undefined)} title={t('cron.runs.clearDay')}>{dayLabel(day, t, lang)} ×</button>
          )}
          <label className="rv-search">
            <Search size={13} aria-hidden="true" />
            <input placeholder={t('cron.runs.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {list.length === 0 && <div className="rt-muted rv-empty">{t('cron.runs.noMatch')}</div>}
          {groups.map((g) => (
            <div key={g.label}>
              <div className="rv-day">{g.label} <span>{t('cron.runs.dayCount', { count: dayTotals(g.label) })}</span></div>
              {g.items.map((r) => (
                <button key={`${r.profile}:${r.id}`} type="button" className={`rv-run rvr${cur?.id === r.id ? ' sel' : ''}`} onClick={() => { setSel(r.id); if (controlled) onOpenRun!(r.id); else setDetail(true) }}>
                  <span className={`rvr-g ${r.status}`} aria-hidden="true">{r.status === 'bad' ? '✗' : r.status === 'live' ? '●' : '✓'}</span>
                  <span className="cs-avatar" style={{ background: botColor(r.profile) }} aria-hidden="true">{botName(r.profile).slice(0, 1).toUpperCase()}</span>
                  <span className="rvr-body">
                    <span className="rvr-top">
                      <b>{r.jobName}</b>
                      <time>{hhmm(r.at, lang)}</time>
                    </span>
                    <span className="rvr-sub">{[botName(r.profile), r.end && r.end > r.at ? durationText(r.end - r.at, t, true) : r.status === 'live' ? t('cron.runs.liveLower') : ''].filter(Boolean).join(' · ')}</span>
                    {compact && r.status !== 'bad' && r.preview && <span className="rvr-sub rvr-pv">{r.preview}</span>}
                    {r.status === 'bad' && <span className="rvr-err">{(r.error ?? '').split('\n')[0] || t('cron.runs.unknownError')}</span>}
                  </span>
                </button>
              ))}
            </div>
          ))}
          {visible.length < list.length && (
            <button type="button" className="cr-btn ghost rv-more" onClick={() => setShown(visibleN + PAGE)}>{t('cron.runs.loadMore')}</button>
          )}
        </aside>
        )}

        {detail && (
        <main className="rv-detail">
          {!controlled && <button type="button" className="cr-btn ghost rv-back" onClick={() => setDetail(false)}>{t('cron.runs.back')}</button>}
          {!cur ? (
            <div className="cron-hint">{t('cron.runs.noneSelected')}</div>
          ) : (
            <>
              <div className="rv-dhead">
                <div className="rv-dtitle">
                  <h2>{cur.jobName}</h2>
                  <div className="rv-dsub">
                    <span className="cron-chip"><i className={cur.status === 'bad' ? 'rv-bad' : cur.status === 'live' ? 'rv-live' : undefined} aria-hidden="true" />{statusText(cur.status, t)}</span>
                    <span>{whenFull(cur, now, t, lang)}</span>
                  </div>
                </div>
                <button type="button" className="cr-btn ghost" disabled={idx >= list.length - 1} onClick={() => go(1)}>{t('cron.runs.prev')}</button>
                <button type="button" className="cr-btn ghost" disabled={idx <= 0} onClick={() => go(-1)}>{t('cron.runs.next')}</button>
                <button type="button" className="cr-btn" onClick={() => rerun(cur)}>{t('cron.action.rerun')}</button>
                {cur.sessionId && host && (
                  <button type="button" className="cr-btn rv-pri" onClick={() => chat(cur)}>{t('cron.runs.continueChat')}</button>
                )}
              </div>
              {note && <div className={note.ok ? 'rt-muted' : 'cron-error'} role={note.ok ? 'status' : 'alert'}>{note.text}</div>}
              {meta.length > 0 && (
                <section className="rv-meta" aria-label={t('cron.runs.metaLabel')}>
                  {meta.map((m) => <div key={m.k}><span className="rt-h">{m.k}</span><b>{m.v}</b></div>)}
                </section>
              )}
              <div className="rv-segrow">
                <div className="rv-seg" role="tablist">
                  {cur.sessionId && (
                    <button type="button" role="tab" aria-selected={seg === 'msgs'} className={seg === 'msgs' ? 'on' : ''} onClick={() => setSeg('msgs')}>{t('cron.runs.tabMessages')}</button>
                  )}
                  <button type="button" role="tab" aria-selected={seg === 'out'} className={seg === 'out' ? 'on' : ''} onClick={() => setSeg('out')}>{t('cron.runs.tabResult')}</button>
                  <button type="button" role="tab" aria-selected={seg === 'log'} className={seg === 'log' ? 'on' : ''} onClick={() => setSeg('log')}>{t('cron.action.log')}</button>
                </div>
              </div>
              {seg === 'msgs' && cur.sessionId ? (
                <div className="rv-msgs" aria-label={t('cron.runs.tabMessages')}>
                  <ChatView key={cur.sessionId} storedId={cur.sessionId} profile={cur.profile} inPane />
                </div>
              ) : seg === 'out' ? (
                <article className="rv-out" aria-label={t('cron.runs.tabResult')}>
                  {cur.preview ? <Markdown>{cur.preview}</Markdown> : <span className="rt-muted">{t('cron.runs.noOutput')}</span>}
                </article>
              ) : (
                <pre className="rv-log" aria-label={t('cron.action.log')}>{cur.error || cur.preview || t('cron.runs.noLog')}</pre>
              )}
            </>
          )}
        </main>
        )}
      </div>
    </div>
  )
}
