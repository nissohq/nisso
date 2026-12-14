import { Bot, CalendarClock, ChevronRight, Folder, House, Inbox, Plus, Search, Settings, SquareCheckBig, SquareArrowOutUpRight, type LucideIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { failedJobs } from '../../shared/cron-status'
import type { InboxItem } from '../../shared/inbox'
import { useEngine } from '../hooks/useEngine'
import { useT } from '../i18n/I18nProvider'
import { usePane } from '../pane/store'
import { OPEN_QUICK_SEARCH } from '../search/CommandPalette'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { groupByDate, sessionTitle, visibleSource } from '../sessions/SessionList'
import { BotAvatar } from '../bots/BotAvatar'
import { SourceIcon } from '../sessions/SourceIcon'
import { unreadStore, useUnread } from '../sessions/unread'
import { usePaneHost } from './PaneHost'
import { ROUTE_LABEL_KEYS, type Route } from './routes'
import { HostGroups } from '../guest/HostGroups'
import { MachineSwitcher } from '../machines/MachineSwitcher'
import { isMobile } from '../mobile/platform'
import { Team } from './SidebarBots'
import { SubscriptionUsage } from './SubscriptionUsage'
import { useSidebarBots } from './useSidebarBots'
import { hasNewVersion, useUpdateState } from '../hooks/useUpdateState'
import { setSettingsSection } from '../settings/sectionStore'
import type { SessionListItem } from '../../shared/chat'
import './sidebar.css'
import { MAIN_BOT } from '../../shared/main-bot'

const RECENT_KEY = 'nisso.sidebar.recent'
const TOOLS_KEY = 'nisso.sidebar.tools'
const TASKS_SEEN_KEY = 'nisso.sidebar.tasksSeen'
const CRON_POLL_MS = 60_000
const RECENT_COUNT = 15

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

/** A collapsible section's open state, remembered across restarts. */
function useRemembered(key: string, fallback = true): [boolean, () => void] {
  const [open, setOpen] = useState(() => readFlag(key, fallback))
  return [
    open,
    () => {
      setOpen(!open)
      try {
        localStorage.setItem(key, open ? '0' : '1')
      } catch {
        /* private mode: the choice just isn't remembered */
      }
    }
  ]
}

/** Tools, top to bottom. An entry shows only when its route exists (Published apps appears once that page is added). */
const TOOLS: { route: string; Icon: LucideIcon }[] = [
  { route: 'bots', Icon: Bot },
  { route: 'cron', Icon: CalendarClock },
  { route: 'tasks', Icon: SquareCheckBig },
  { route: 'files', Icon: Folder },
  { route: 'apps', Icon: SquareArrowOutUpRight }
]
const LABELS: Record<string, string> = ROUTE_LABEL_KEYS
const toolRoutes = (): { route: Route; Icon: LucideIcon }[] => TOOLS.filter((t) => t.route in LABELS) as { route: Route; Icon: LucideIcon }[]

/** The OS account's full name (empty until it is known). */
function useUserName(): string {
  const [name, setName] = useState('')
  useEffect(() => {
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.userName?.())
      .then((n) => live && typeof n === 'string' && setName(n))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return name
}

function useFailingCron(): boolean {
  const { api } = useEngine()
  const [bad, setBad] = useState(false)
  useEffect(() => {
    let live = true
    const load = () =>
      void Promise.resolve()
        .then(() => api.cronJobs?.('all'))
        .then((j) => live && setBad(failedJobs(j ?? []).length > 0))
        .catch(() => {})
    load()
    const t = setInterval(load, CRON_POLL_MS)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [api])
  return bad
}

/** The 5 newest conversations over all visible bots (and the main agent), newest first. */
function useRecent(profiles: string[], enabled: boolean): SessionListItem[] {
  const [rows, setRows] = useState<SessionListItem[]>([])
  const key = profiles.join('|')
  useEffect(() => {
    if (!enabled) return
    let live = true
    const load = () =>
      void Promise.all(profiles.map((p) => Promise.resolve(window.nisso.sessions({ profile: p, offset: 0 })).catch(() => [] as SessionListItem[]))).then((lists) => {
        if (!live) return
        const merged = [...new Map(lists.flat().map((r) => [`${r.profile}:${r.id}`, r])).values()].filter((r) => r.lastActive != null).sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
        unreadStore().noteRows(merged)
        setRows(merged.slice(0, RECENT_COUNT))
      })
    load()
    const t = setInterval(load, CRON_POLL_MS)
    return () => {
      live = false
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])
  return rows
}

interface Props {
  route?: Route
  onNavigate?: (r: Route) => void
  /** inbox counter. */
  badge?: number
  /** The inbox: which bots have a to-do. */
  items?: InboxItem[]
}

const NO_ITEMS: InboxItem[] = []

/**
 * The left sidebar: connection + new conversation, search, inbox / Home, the latest conversations, the team (bots
 * that are not hidden, each expandable), the tools and the settings.
 */
export function SessionSidebar({ route, onNavigate, badge = 0, items = NO_ITEMS }: Props = {}) {
  const { t } = useT()
  const host = usePaneHost()
  const pane = usePane()
  const team = useSidebarBots(items)
  const allBots = useBots()
  const nameOf = useBotNames()
  const user = useUserName()
  const failing = useFailingCron()
  const [update] = useUpdateState()
  const [recentOpen, toggleRecent] = useRemembered(RECENT_KEY)
  const [toolsOpen, toggleTools] = useRemembered(TOOLS_KEY)
  // The "new" pill on Tasks stays until the page has been visited once (and left).
  const [tasksSeen, setTasksSeen] = useState(() => readFlag(TASKS_SEEN_KEY, false))
  useEffect(() => {
    if (route !== 'tasks') return
    return () => {
      setTasksSeen(true)
      try {
        localStorage.setItem(TASKS_SEEN_KEY, '1')
      } catch {
        /* private mode: the pill just shows again next time */
      }
    }
  }, [route])
  const active = pane.tabs.find((t) => t.id === pane.active)
  const activeSession = active?.kind === 'chat' && active.sessionId ? active.sessionId : null
  const unread = useUnread()
  const recent = useRecent(['default', ...team.bots.map((b) => b.name).filter((n) => n !== 'default')], recentOpen)
  void allBots
  const go = (r: Route) => onNavigate?.(r)
  const current = (r: Route) => (route === r ? 'page' : undefined)
  return (
    <nav className="sess-sidebar sb" aria-label={t('shell.sidebar.label')}>
      <div className="sb-head">
        {/* The machine switcher in place of the wordmark chip: which Nisso is in use, and whether it answers. */}
        {isMobile() ? <span className="sb-chip" /> : <MachineSwitcher user={user} />}
        {/* inbox, Home, Search and New conversation: one icon group at the right of the head row (2026-12-11). */}
        <div className="sb-quick">
          <button type="button" className="sb-quick-btn" aria-label={t('shell.routes.inbox')} title={t('shell.routes.inbox')} aria-current={current('inbox')} onClick={() => go('inbox')}>
            <Inbox size={17} strokeWidth={1.9} aria-hidden="true" />
            {badge > 0 && (
              <span className="sb-quick-count" data-testid="rail-badge">
                {badge}
              </span>
            )}
          </button>
          <button type="button" className="sb-quick-btn" aria-label={t('shell.routes.home')} title={t('shell.routes.home')} aria-current={current('home')} onClick={() => go('home')}>
            <House size={17} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button type="button" className="sb-quick-btn" aria-label={t('shell.sidebar.search')} title={`${t('shell.sidebar.search')} (⌘K)`} onClick={() => window.dispatchEvent(new Event(OPEN_QUICK_SEARCH))}>
            <Search size={17} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sb-quick-btn"
            aria-label={t('shell.newChat')}
            title={t('shell.newChat')}
            onClick={() => host.open({ kind: 'chat', sessionId: '', profile: 'default', title: t('shell.newChat') }, { inPlace: true })}
          >
            <Plus size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="sb-scroll">
        <button type="button" className="sb-sec" aria-expanded={recentOpen} onClick={toggleRecent}>
          <ChevronRight className="sb-chev" size={12} strokeWidth={2} aria-hidden="true" />
          {t('shell.sidebar.recent')}
        </button>
        {recentOpen &&
          groupByDate(recent).map((g) => (
            <div key={g.label} className="sb-group" role="group" aria-label={g.label}>
              <span className="sb-group-label">{g.label}</span>
              {g.rows.map((s) => (
                <button
                  key={`${s.profile}:${s.id}`}
                  type="button"
                  className="sb-row sb-recent"
                  aria-current={s.id === activeSession ? 'true' : undefined}
                  onClick={() => host.open({ kind: 'chat', sessionId: s.id, profile: s.profile || 'default', title: sessionTitle(s) }, { inPlace: true, sameAs: s.lineage })}
                >
                  <span className="sb-recent-title">{sessionTitle(s)}</span>
                  {visibleSource(s) && <SourceIcon source={visibleSource(s)!} />}
                  {unread.ids.has(s.id) && <span className="unread-dot" role="img" aria-label={t('shell.sidebar.newReply')} />}
                  <span className="sb-recent-bot" title={nameOf(s.profile || MAIN_BOT)}>
                    <BotAvatar profile={s.profile || 'default'} label={nameOf(s.profile || MAIN_BOT)} size={18} />
                  </span>
                </button>
              ))}
            </div>
          ))}

        <Team {...team} items={items} activeSession={activeSession} />
        <HostGroups chat={active ? (active.kind === 'chat' ? active.profile : '') : null} />

        <button type="button" className="sb-sec" aria-expanded={toolsOpen} onClick={toggleTools}>
          <ChevronRight className="sb-chev" size={12} strokeWidth={2} aria-hidden="true" />
          {t('shell.sidebar.tools')}
        </button>
        {toolsOpen &&
          toolRoutes().map(({ route: r, Icon }) => (
            <button key={r} type="button" className="sb-row sb-tool" aria-label={t(ROUTE_LABEL_KEYS[r])} aria-current={current(r)} onClick={() => go(r)}>
              <span className="sb-tool-ico">
                <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
              </span>
              {t(ROUTE_LABEL_KEYS[r])}
              {r === 'cron' && failing && <span className="sb-bad" role="img" aria-label={t('shell.sidebar.failingRun')} />}
              {r === 'tasks' && !tasksSeen && <span className="sb-new">{t('shell.sidebar.newPill')}</span>}
            </button>
          ))}
      </div>

      <SubscriptionUsage />
      <div className="sb-foot">
        <button type="button" className="sb-me" aria-current={current('profile')} title={t('shell.routes.profile')} onClick={() => go('profile')}>
          <span className="sb-user-ava" aria-hidden="true">
            {user ? [...user][0].toUpperCase() : ''}
          </span>
          <span className="sb-user">{user || t('shell.routes.profile')}</span>
        </button>
        {hasNewVersion(update) && (
          <button
            type="button"
            className="sb-update-pill"
            aria-label={t('updates.pillLabel')}
            title={t('updates.pillLabel')}
            onClick={() => {
              setSettingsSection('updates')
              go('settings')
            }}
          >
            {t('updates.pill')}
          </button>
        )}
        <button type="button" className="sb-icon-btn" aria-label={t('shell.routes.settings')} aria-current={current('settings')} title={t('shell.routes.settings')} onClick={() => go('settings')}>
          <Settings size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </nav>
  )
}
