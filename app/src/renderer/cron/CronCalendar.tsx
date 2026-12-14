import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CronJob } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatMonth } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { botColor, botTint } from '../ui/botColor'
import { BLOCK_PX, dayBlocks, HOUR_PX, rangeLabel, topOf, weekStartOf } from './cronCal'
import { botLabel, jobKey } from './CronList'
import { addDays, clockHM, clockOf, startOfDay, WEEKDAY_MINI_KEYS, WEEKDAY_SHORT_KEYS } from './dateLabels'
import type { RunItem } from './runsData'
import './cronSchedule.css'

/** Monday first, as cron weekday numbers (0 = Sunday). */
const MON_FIRST = [1, 2, 3, 4, 5, 6, 0] as const
const HOURS = Array.from({ length: 24 }, (_, h) => h)

type Range = 'week' | 'day'

/** Week / day calendar: runs of the past from the real history, the future from the computed next fires. */
export function CronCalendar({ jobs, runs, now, selectedKey, onSelect }: {
  jobs: CronJob[]
  runs: RunItem[] | null
  now: number
  selectedKey: string | null
  onSelect(job: CronJob): void
}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [anchor, setAnchor] = useState(() => startOfDay(now))
  const [range, setRange] = useState<Range>('week')
  const scroller = useRef<HTMLDivElement>(null)
  const today = startOfDay(now)
  const first = range === 'week' ? weekStartOf(anchor) : anchor
  const count = range === 'week' ? 7 : 1
  const days = useMemo(() => Array.from({ length: count }, (_, i) => addDays(first, i)), [first, count])

  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 7 * HOUR_PX })
    // Only on open: the user's scrolling after that is theirs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const blocks = useMemo(() => days.map((d) => dayBlocks(jobs, runs, d, now)), [days, jobs, runs, now])
  const bots = useMemo(() => [...new Map(jobs.map((j) => [j.profile, botLabel(j)])).entries()].sort((a, b) => a[1].localeCompare(b[1], lang)), [jobs, lang])
  const step = range === 'week' ? 7 : 1

  // Mini month of the anchor day, Monday first; the picked week is highlighted.
  const mm = new Date(anchor)
  const monthFirst = new Date(mm.getFullYear(), mm.getMonth(), 1).getTime()
  const gridStart = weekStartOf(monthFirst)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i)).filter((d, i) => i < 35 || new Date(d).getMonth() === mm.getMonth())
  const weekEnd = addDays(weekStartOf(anchor), 7)
  const inWeek = (d: number) => (range === 'week' ? d >= weekStartOf(anchor) && d < weekEnd : d === anchor)
  const shiftMonth = (n: number) => setAnchor(new Date(mm.getFullYear(), mm.getMonth() + n, 1).getTime())

  return (
    <div className="cc">
      <aside className="cc-side" aria-label={t('cron.cal.sideLabel')}>
        <div className="cc-mini">
          <div className="cc-mhead">
            <b>{t('cron.cal.monthTitle', { year: mm.getFullYear(), month: formatMonth(mm, lang) })}</b>
            <span>
              <button type="button" className="cs-ico" aria-label={t('cron.cal.prevMonth')} onClick={() => shiftMonth(-1)}><ChevronLeft size={14} aria-hidden="true" /></button>
              <button type="button" className="cs-ico" aria-label={t('cron.cal.nextMonth')} onClick={() => shiftMonth(1)}><ChevronRight size={14} aria-hidden="true" /></button>
            </span>
          </div>
          <div className="cc-mgrid">
            {MON_FIRST.map((d) => <span key={d} className="cc-mh">{t(WEEKDAY_MINI_KEYS[d])}</span>)}
            {cells.map((d) => {
              const dd = new Date(d)
              const cls = ['cc-md', d === today ? 'today' : inWeek(d) ? 'week' : '', dd.getMonth() === mm.getMonth() ? '' : 'out'].filter(Boolean).join(' ')
              return (
                <button type="button" key={d} className={cls} aria-label={t('cron.range.day', { month: formatMonth(dd, lang), day: dd.getDate() })} onClick={() => setAnchor(d)}>{dd.getDate()}</button>
              )
            })}
          </div>
        </div>
        <div className="cc-bots">
          <span>{t('cron.cal.bots')}</span>
          {bots.map(([id, label]) => (
            <div key={id} className="cc-bot"><i style={{ background: botColor(id) }} />{label}</div>
          ))}
        </div>
      </aside>
      <div className="cc-main">
        <div className="cc-bar">
          <button type="button" className="cs-btn" onClick={() => setAnchor(today)}>{t('cron.cal.today')}</button>
          <button type="button" className="cs-ico" aria-label={range === 'week' ? t('cron.cal.prevWeek') : t('cron.cal.prevDay')} onClick={() => setAnchor(addDays(anchor, -step))}><ChevronLeft size={16} aria-hidden="true" /></button>
          <button type="button" className="cs-ico" aria-label={range === 'week' ? t('cron.cal.nextWeek') : t('cron.cal.nextDay')} onClick={() => setAnchor(addDays(anchor, step))}><ChevronRight size={16} aria-hidden="true" /></button>
          <b className="cc-title">{range === 'day' ? formatDate(new Date(first), lang, 'day') : rangeLabel(first, 7, t, lang)}</b>
          <span className="cs-grow" />
          <div className="cs-seg" role="group" aria-label={t('cron.cal.range')}>
            <button type="button" aria-pressed={range === 'day'} onClick={() => setRange('day')}>{t('cron.cal.day')}</button>
            <button type="button" aria-pressed={range === 'week'} onClick={() => setRange('week')}>{t('cron.cal.week')}</button>
          </div>
        </div>
        <div className="cc-days">
          {days.map((d) => (
            <div key={d} className="cc-dh">
              {t(WEEKDAY_SHORT_KEYS[new Date(d).getDay()])}
              <span className={d === today ? 'today' : ''}>{new Date(d).getDate()}</span>
            </div>
          ))}
        </div>
        <div className="cc-scroll" ref={scroller}>
          <div className="cc-grid">
            <div className="cc-hours">
              {HOURS.map((h) => <div key={h}>{h === 0 ? '' : clockHM(h, 0, lang)}</div>)}
            </div>
            {days.map((d, i) => (
              <div key={d} className={`cc-col${d === today ? ' today' : ''}`} data-day={d}>
                {blocks[i].map((b) => (
                  <button
                    type="button"
                    key={b.key}
                    className={`cs-blk${b.failed ? ' failed' : ''}${b.past ? ' past' : ''}${selectedKey === jobKey(b.job) ? ' sel' : ''}`}
                    style={{ top: b.top + 1, height: BLOCK_PX, left: `calc(${(b.lane / b.lanes) * 100}% + 3px)`, width: `calc(${100 / b.lanes}% - 6px)`, background: botTint(b.job.profile, 18), borderLeftColor: botColor(b.job.profile) }}
                    aria-label={t(b.failed ? 'cron.cal.blockFailed' : 'cron.cal.block', { time: clockOf(b.at, lang), name: b.job.name || b.job.id })}
                    title={t('cron.cal.block', { time: clockOf(b.at, lang), name: b.job.name || b.job.id })}
                    onClick={() => onSelect(b.job)}
                  >
                    <b>{clockOf(b.at, lang)}</b>
                    <span>{b.job.name || b.job.id}</span>
                  </button>
                ))}
                {d === today && <div className="cc-now" style={{ top: topOf(now) }} data-testid="now-line"><i /></div>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
