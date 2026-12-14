import { ChevronDown, ChevronRight, Clock } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { groupInbox, type InboxItem } from '../../shared/inbox'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import type { PresenceInfo } from '../../shared/ipc'
import { errorOf, writeCronFilter } from '../cron/cronUtil'
import { BotAvatar } from '../bots/BotAvatar'
import { useBotNames } from '../hooks/useBotNames'
import { useNav } from '../shell/Nav'
import { awayDelta, awayLine, botCounts, collapsedLine, overflow, routinesToday } from './brief'
import { InboxRow } from './InboxRow'
import type { BriefData } from './useBriefData'
import { MAIN_BOT } from '../../shared/main-bot'

const TODO_SHOWN = 4
const COLLAPSED_AT_KEY = 'nisso.brief.collapsedAt'

function readCollapsedAt(): string | null {
  try {
    return localStorage.getItem(COLLAPSED_AT_KEY)
  } catch {
    return null
  }
}
function writeCollapsedAt(at: number): void {
  try {
    localStorage.setItem(COLLAPSED_AT_KEY, String(at))
  } catch {
    /* storage unavailable: not remembered */
  }
}

function Section({ title, count, children }: { title: string; count?: ReactNode; children: ReactNode }) {
  return (
    <section className="brief-sec">
      <h3 className="brief-h">
        {title}
        {count}
      </h3>
      {children}
    </section>
  )
}

function More({ n, onClick }: { n: number; onClick: () => void }) {
  const { t } = useT()
  if (n <= 0) return null
  return (
    <button type="button" className="brief-more" onClick={onClick}>
      {t('home.brief.andMore', { count: n })}
    </button>
  )
}

/** Today's summary (on the phone only the inbox rows navigate; the other sections are read-only): inbox (answerable), routines and bots in one card. */
export function BriefCard({
  items,
  data,
  variant = 'desktop',
  onOpenItem
}: {
  items: InboxItem[]
  data: BriefData
  variant?: 'desktop' | 'mobile'
  onOpenItem?: (key: string) => void
}) {
  const api = window.nisso
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nav = useNav()
  const nameOf = useBotNames()
  const mobile = variant === 'mobile'
  const [open, setOpen] = useState(false)
  const [away, setAway] = useState<PresenceInfo | null>(null)
  const lastAt = useRef<number | null>(null)

  useEffect(() => {
    if (mobile) return
    let live = true
    const apply = (p: PresenceInfo | null): void => {
      if (!live || !p) return
      lastAt.current = p.at
      if (p.returned && String(p.at) !== readCollapsedAt()) {
        setOpen(true)
        setAway(p)
        // Shown: main stops handing this return out (it survives a blur/refocus until here).
        void Promise.resolve().then(() => api.presenceAck?.(p.at)).catch(() => {})
      }
    }
    // Rejects in fallback mode (no presence handler): the card then just stays collapsed.
    void Promise.resolve()
      .then(() => api.presence())
      .then(apply)
      .catch(() => {})
    const off = api.onPresence?.(apply)
    return () => {
      live = false
      off?.()
    }
  }, [api, mobile])

  const toggle = (): void => {
    if (open) {
      if (!mobile && lastAt.current != null) writeCollapsedAt(lastAt.current)
      setAway(null)
    }
    setOpen(!open)
  }

  const { bots, botsDown, jobs, jobsDown, runs, runsDown, nowMs } = data
  const routinesDown = (jobsDown && !jobs) || runsDown
  const nowS = Math.floor(nowMs / 1000)
  const todo = groupInbox(items, nowS).todo
  const routines = jobs && runs && !runsDown ? routinesToday(jobs, runs, nowMs) : null
  const todoShown = todo.slice(0, TODO_SHOWN)
  const todoMore = todo.length - todoShown.length
  const info = groupInbox(items, nowS).info
  const failedRows = overflow(routines?.failing ?? [])
  const counts = bots ? botCounts(bots, items) : null
  const working = (bots ?? []).filter((b) => b.state === 'working' && b.task)
  const workingRows = overflow(working)

  const openCron = (): void => {
    writeCronFilter('bad')
    nav.navigate('cron')
  }
  const join = (parts: (string | false)[]): string => parts.filter(Boolean).join(' · ')
  const routineHead = routines
    ? join([
        routines.ok + routines.failed + routines.live + routines.upcoming === 0 ? t('home.brief.routinesNone') : false,
        routines.ok > 0 && t('home.brief.ok', { count: routines.ok }),
        routines.failed > 0 && t('home.brief.failed', { count: routines.failed }),
        routines.upcoming > 0 && t('home.brief.upcoming', { count: routines.upcoming })
      ])
    : ''
  const botHead = counts
    ? join([
        counts.working > 0 && t('home.brief.working', { count: counts.working }),
        counts.idle > 0 && t('home.brief.idle', { count: counts.idle }),
        counts.stuckTasks > 0 && t('home.brief.stuckTasks', { count: counts.stuckTasks })
      ])
    : ''

  return (
    <section className="brief-card" aria-label={t('home.brief.title')}>
      <div className="brief-head">
        <BotAvatar profile={MAIN_BOT} label={nameOf(MAIN_BOT)} size={24} />
        <span className="brief-from">{nameOf(MAIN_BOT)}</span>
        <h2 className="brief-title">{t('home.brief.title')}</h2>
        <span className="brief-date">{formatDate(new Date(nowMs), lang, 'day')}</span>
        <span className="brief-time">{formatTime(new Date(nowMs), lang)}</span>
        <button
          type="button"
          className="icon-btn brief-chev"
          aria-expanded={open}
          aria-label={open ? t('home.brief.collapse') : t('home.brief.expand')}
          onClick={toggle}
        >
          {open ? <ChevronDown size={16} strokeWidth={1.6} aria-hidden="true" /> : <ChevronRight size={16} strokeWidth={1.6} aria-hidden="true" />}
        </button>
      </div>
      {!open && (
        <button type="button" className="brief-line" onClick={toggle}>
          {collapsedLine(todo.length, routines, t)}
        </button>
      )}
      {open && (
        <div className="brief-body">
          <p className="brief-text">{collapsedLine(todo.length, routines, t)}</p>
          {away && (
            <p className="brief-away">
              <span className="ir-av-sys brief-away-av" aria-hidden="true">
                <Clock size={12} strokeWidth={1.6} />
              </span>
              {awayLine(awayDelta(items, away.since, nowS), t)}
            </p>
          )}
          <Section title={t('home.brief.todoTitle')} count={<span className="brief-n">{` (${todo.length})`}</span>}>
            {todo.length === 0 ? (
              <p className="brief-note">{t('home.brief.todoNone')}</p>
            ) : (
              <div className="brief-box">
                <ul className="brief-msgs">
                  {todoShown.map((i) => (
                    <InboxRow key={i.key} item={i} variant="compact" mode="todo" nameOf={nameOf} onOpen={(k) => onOpenItem?.(k)} />
                  ))}
                </ul>
                {todoMore > 0 && !mobile && (
                  <button type="button" className="brief-more" onClick={() => nav.navigate('inbox')}>
                    {t('home.brief.moreInbox', { count: todoMore })}
                  </button>
                )}
                <div className="brief-foot">
                  <span>{t('home.brief.counts', { todo: todo.length, info: info.length })}</span>
                  {!mobile && (
                    <button type="button" className="brief-open" onClick={() => nav.navigate('inbox')}>
                      {t('home.brief.openInbox')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </Section>
          <Section title={`${t('home.brief.routinesTitle')}${routineHead && !routinesDown ? ` · ${routineHead}` : ''}`}>
            {routinesDown ? (
              <p className="brief-note">{t('common.unavailable')}</p>
            ) : (
              <>
                <ul className="brief-rows">
                  {failedRows.shown.map((r) => (
                    <li key={`${r.profile}:${r.id}`} className="brief-row">
                      <button type="button" className="brief-row-main" disabled={mobile} onClick={openCron}>
                        <span className="brief-row-title">{r.name || r.id}</span>
                        {errorOf(r) && <span className="brief-row-sub">{errorOf(r)}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
                {!mobile && <More n={failedRows.more} onClick={openCron} />}
              </>
            )}
          </Section>
          <Section title={`${t('home.brief.botsTitle')}${botHead && !(botsDown && !bots) ? ` · ${botHead}` : ''}`}>
            {botsDown && !bots ? (
              <p className="brief-note">{t('common.unavailable')}</p>
            ) : (
              <>
                <ul className="brief-rows">
                  {workingRows.shown.map((b) => (
                    <li key={b.name} className="brief-row">
                      <button type="button" className="brief-row-main" disabled={mobile} onClick={() => nav.openBot(b.name)}>
                        <span className="brief-row-title">{b.displayName}</span>
                        <span className="brief-row-sub">{b.task}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {!mobile && <More n={workingRows.more} onClick={() => nav.navigate('bots')} />}
              </>
            )}
          </Section>
        </div>
      )}
    </section>
  )
}
