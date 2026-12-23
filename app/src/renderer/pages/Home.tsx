import { Bell, ChevronDown, ChevronRight, Clock, MessageSquare } from 'lucide-react'
import { MachineTag } from '../machines/MachineTag'
import { readOtherKey } from '../../shared/machines-inbox'
import { useEffect, useMemo, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { liveLang } from '../../shared/i18n/errors'
import { formatTime } from '../../shared/i18n/format'
import { groupInbox, isTodo, type InboxItem } from '../../shared/inbox'
import { previewOf, senderOf, subjectOf } from '../../shared/inboxText'
import { BotAvatar, hueOf } from '../bots/BotAvatar'
import { StartComposer } from '../chat/StartComposer'
import { AWAY_LOOKBACK_S } from '../home/brief'
import { useBriefData } from '../home/useBriefData'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useOwnerName } from '../hooks/useOwnerName'
import { useT } from '../i18n/I18nProvider'
import { previewLine, rowTime, sessionTitle } from '../sessions/SessionList'
import { isMobile } from '../mobile/platform'
import { ProjectTag } from '../projects/ProjectTag'
import { useProjects } from '../projects/useProjects'
import { useNav } from '../shell/Nav'
import { BackgroundPattern } from '../ui/BackgroundPattern'
import './home-today.css'

const MAX_DONE = 6
const MAX_WAITING = 5
/** Recent conversations shown at first, and once the list is opened. */
const FEW_RECENT = 4
const MAX_RECENT = 15
const ORCHESTRATOR = 'default'

interface Props {
  items: InboxItem[]
  server?: 'up' | 'down'
  /** A row opens its item in the inbox page via onSelect (on the phone onSelect itself goes to the item). */
  onSelect?: (key: string | null) => void
}

interface DoneRow {
  key: string
  at: number
  who: string
  title: string
  detail: string | null
  project: string | null
  open(): void
}

const hhmm = (s: number) => formatTime(new Date(s * 1000), liveLang())

type Part = 'morning' | 'day' | 'evening'
const GREETING: Record<Part, { named: string; plain: string }> = {
  morning: { named: 'home.today.morning', plain: 'home.today.morningPlain' },
  day: { named: 'home.today.day', plain: 'home.today.dayPlain' },
  evening: { named: 'home.today.evening', plain: 'home.today.eveningPlain' }
}

function partOfDay(nowMs: number): Part {
  const h = new Date(nowMs).getHours()
  return h >= 4 && h < 10 ? 'morning' : h >= 10 && h < 18 ? 'day' : 'evening'
}

/** The newest conversations with the main agent and every bot, newest first. */
function useRecent(server: 'up' | 'down'): SessionListItem[] {
  const names = useBots().map((b) => b.name)
  const profiles = [ORCHESTRATOR, ...names.filter((n) => n !== ORCHESTRATOR)].join('|')
  const [rows, setRows] = useState<SessionListItem[]>([])
  useEffect(() => {
    let live = true
    const of = (profile: string) =>
      Promise.resolve()
        .then(() => window.nisso.sessions({ profile, offset: 0 }))
        .then((r) => (Array.isArray(r) ? r : []))
        .catch((): SessionListItem[] => [])
    void Promise.all(profiles.split('|').map(of)).then((lists) => {
      if (!live) return
      const byId = new Map(lists.flat().map((r) => [`${r.profile}:${r.id}`, r]))
      setRows([...byId.values()].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0)).slice(0, MAX_RECENT))
    })
    return () => {
      live = false
    }
  }, [server, profiles])
  return rows
}

/** Home: a greeting, the chat's composer for a new task, the recent conversations to pick up, what got done
 * in the last hours and what waits on the owner. */
export function Home({ items, server = 'up', onSelect }: Props) {
  const { t } = useT()
  const nav = useNav()
  const mobile = isMobile()
  const owner = useOwnerName()
  const nameOf = useBotNames()
  const data = useBriefData(server)
  const nowS = Math.floor(data.nowMs / 1000)
  const [allRecent, setAllRecent] = useState(false)
  const recent = useRecent(server)
  const { enabled: hasProjects, byId, ofItem, ofJob, ofSession } = useProjects()
  const tag = (id: string | null) => byId(id) && <ProjectTag id={id} />

  const openItem = (key: string) => {
    onSelect?.(key)
    if (!mobile && !readOtherKey(key)) nav.navigate('inbox')
  }

  const waiting = useMemo(() => groupInbox(items, nowS).todo, [items, nowS])

  const done = useMemo<DoneRow[]>(() => {
    const from = nowS - AWAY_LOOKBACK_S
    const rows: DoneRow[] = []
    const seenRuns = new Set<string>()
    for (const i of items) {
      if (i.closed || isTodo(i) || i.at < from) continue
      if (i.runId) seenRuns.add(i.runId)
      rows.push({ key: i.key, at: i.at, who: i.cronProfile ?? i.who, title: subjectOf(i), detail: previewOf(i), project: ofItem(i), open: () => openItem(i.key) })
    }
    for (const r of data.runs ?? []) {
      if (r.status !== 'ok' || seenRuns.has(r.id)) continue
      // Run times are in milliseconds, inbox times in seconds.
      const at = Math.floor((r.end ?? r.at) / 1000)
      if (at < from) continue
      const detail = r.preview.split('\n').find((l) => l.trim())?.trim() ?? null
      rows.push({ key: `run:${r.id}`, at, who: r.profile, title: r.jobName, detail, project: ofJob(r.profile, r.jobId), open: () => (r.sessionId ? nav.openSession(r.sessionId, r.profile) : nav.navigate('cron')) })
    }
    return rows.sort((a, b) => b.at - a.at)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, data.runs, nowS, ofItem, ofJob])

  const sub = [
    done.length > 0 ? t('home.today.doneLine', { count: done.length }) : '',
    waiting.length > 0 ? t('home.today.waitingLine', { count: waiting.length }) : t('home.today.nothingWaiting')
  ]
    .filter(Boolean)
    .join(' ')

  const waitText = (i: (typeof waiting)[number]) => (
    <span className="ht-wait-text">
      <span className="ht-wait-title">{subjectOf(i)}</span>
      <span className="ht-wait-meta">
        {i.kind === 'homebase' || i.kind === 'engine' || i.kind === 'notice' ? senderOf(i, nameOf) : (i.machine?.bot ?? nameOf(i.cronProfile ?? i.who))}, {hhmm(i.firstAt ?? i.at)} <MachineTag item={i} />
      </span>
    </span>
  )

  const waitingCard = (
    <section className="ht-card" aria-labelledby="ht-wait-h">
      <div className="ht-card-head">
        <Bell size={17} strokeWidth={1.8} aria-hidden="true" />
        <h2 id="ht-wait-h">{t('home.today.waiting')}</h2>
        <span className="ht-count">{waiting.length}</span>
      </div>
      {waiting.length === 0 ? (
        <p className="ht-empty">{t('home.today.waitingEmpty')}</p>
      ) : (
        <ul className="ht-list">
          {waiting.slice(0, MAX_WAITING).map((i) => (
            <li key={i.key} className={mobile ? 'ht-wait is-tap' : 'ht-wait'} style={{ ['--hue' as string]: hueOf(i.cronProfile ?? i.who) }}>
              {mobile ? (
                // On the phone the whole row opens the item.
                <button type="button" className="ht-wait-open" onClick={() => openItem(i.key)}>
                  {waitText(i)}
                  {tag(ofItem(i))}
                  <ChevronRight className="ht-wait-go" size={18} strokeWidth={1.8} aria-hidden="true" />
                </button>
              ) : (
                <>
                  {waitText(i)}
                  {tag(ofItem(i))}
                  <button type="button" className="ht-review" onClick={() => openItem(i.key)}>
                    {t('home.today.review')}
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )

  return (
    <>
    <BackgroundPattern page />
    <div className={hasProjects ? 'ht has-projects' : 'ht'}>
      <header className="ht-head">
        <h1 className="ht-title">{owner ? t(GREETING[partOfDay(data.nowMs)].named, { name: owner }) : t(GREETING[partOfDay(data.nowMs)].plain)}</h1>
        <p className="ht-sub">{sub}</p>
      </header>

      <StartComposer project={null} />

      {/* A phone shows one column: what waits on the owner comes first. */}
      {mobile && waitingCard}

      {recent.length > 0 && (
        <section className="ht-card" aria-labelledby="ht-recent-h">
          <div className="ht-card-head">
            <MessageSquare size={17} strokeWidth={1.8} aria-hidden="true" />
            <h2 id="ht-recent-h">{t('home.today.recent')}</h2>
            <button type="button" className="ht-link" onClick={() => nav.navigate('sessions')}>
              {t('home.today.allRecent')}
            </button>
          </div>
          <ul className="ht-list" id="ht-recent-list">
            {(allRecent ? recent : recent.slice(0, FEW_RECENT)).map((s) => (
              <li key={`${s.profile}:${s.id}`}>
                <button type="button" className="ht-done" onClick={() => nav.openSession(s.id, s.profile)}>
                  <BotAvatar profile={s.profile || ORCHESTRATOR} label={nameOf(s.profile || ORCHESTRATOR)} size={22} className="ht-avatar" />
                  <span className="ht-done-text ht-recent-text">
                    <b>{sessionTitle(s)}</b>
                    {previewLine(s) && <span> {previewLine(s)}</span>}
                  </span>
                  {tag(ofSession(s.profile, s.id, s.lineage))}
                  <time className="ht-when">{rowTime(s.lastActive)}</time>
                </button>
              </li>
            ))}
          </ul>
          {recent.length > FEW_RECENT && (
            <button type="button" className="ht-more" aria-expanded={allRecent} aria-controls="ht-recent-list" onClick={() => setAllRecent((v) => !v)}>
              <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
              {allRecent ? t('home.today.fewerRecent') : t('home.today.moreRecent')}
            </button>
          )}
        </section>
      )}

      <div className="ht-grid">
        <section className="ht-card" aria-labelledby="ht-done-h">
          <div className="ht-card-head">
            <Clock size={17} strokeWidth={1.8} aria-hidden="true" />
            <h2 id="ht-done-h">{t('home.today.done')}</h2>
            <span className="ht-count">{t('home.today.doneCount', { count: done.length })}</span>
          </div>
          {done.length === 0 ? (
            <p className="ht-empty">{t('home.today.doneEmpty')}</p>
          ) : (
            <ul className="ht-list">
              {done.slice(0, MAX_DONE).map((r) => (
                <li key={r.key}>
                  <button type="button" className="ht-done" onClick={r.open}>
                    <time className="ht-time">{hhmm(r.at)}</time>
                    <BotAvatar profile={r.who} label={nameOf(r.who)} size={22} className="ht-avatar" />
                    <span className="ht-done-text">
                      <b>{r.title}</b>
                      {r.detail && <span> {r.detail}</span>}
                    </span>
                    {tag(r.project)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        {!mobile && waitingCard}
      </div>
    </div>
    </>
  )
}
