import { Check, ChevronRight, EyeOff, List, MessageSquarePlus, Pencil, Pin, PinOff, Settings, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import type { InboxItem } from '../../shared/inbox'
import { BotAvatar } from '../bots/BotAvatar'
import { usePaneStore } from '../pane/store'
import { NEW_TAB_ICON, RowContextMenu, type RowMenuItem } from '../sessions/RowContextMenu'
import { groupByDate, previewLine, sessionTitle, visibleSource } from '../sessions/SessionList'
import { SourceIcon } from '../sessions/SourceIcon'
import { useUnread } from '../sessions/unread'
import { botColor } from '../ui/botColor'
import { useNav } from './Nav'
import { usePaneHost } from './PaneHost'
import { useBotSessions, type SidebarBot } from './useSidebarBots'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'

const OPEN_KEY = 'nisso.sidebar.openBots'
const TEAM_KEY = 'nisso.sidebar.team'

function readOpen(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

interface TeamProps {
  bots: SidebarBot[]
  all: SidebarBot[]
  hiddenCount: number
  hiddenWaiting: boolean
  setBotHidden: (name: string, hide: boolean) => void
  items: InboxItem[]
  activeSession: string | null
}

/** The Team group: visible bots (each expandable to its latest conversations), or the Manage bots checklist. */
export function Team({ bots, all, hiddenCount, hiddenWaiting, setBotHidden, items, activeSession }: TeamProps) {
  const { t } = useT()
  const [manage, setManage] = useState(false)
  const [teamOpen, setTeamOpen] = useState(() => {
    try {
      return localStorage.getItem(TEAM_KEY) !== '0'
    } catch {
      return true
    }
  })
  const toggleTeam = () => {
    setTeamOpen(!teamOpen)
    try {
      localStorage.setItem(TEAM_KEY, teamOpen ? '0' : '1')
    } catch {
      /* private mode: the choice just isn't remembered */
    }
  }
  const [open, setOpenState] = useState<string[]>(readOpen)
  const toggle = (name: string) => {
    const next = open.includes(name) ? open.filter((n) => n !== name) : [...open, name]
    setOpenState(next)
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify(next))
    } catch {
      /* private mode: the choice just isn't remembered */
    }
  }
  return (
    <section aria-label={t('settings.bots.team')}>
      <div className="sb-team-head">
        <button type="button" className="sb-sec sb-team-toggle" aria-expanded={teamOpen} onClick={toggleTeam}>
          <ChevronRight className="sb-chev" size={12} strokeWidth={2} aria-hidden="true" />
          {t('settings.bots.team')}
        </button>
        <span className="sb-spacer" />
        {teamOpen && (
          <button
            type="button"
            className={manage ? 'sb-icon-btn sb-manage-btn is-on' : 'sb-icon-btn sb-manage-btn sb-manage-text'}
            aria-label={manage ? t('bots.list.done') : t('shell.bots.manage')}
            title={manage ? t('bots.list.done') : hiddenCount > 0 ? t('shell.bots.manageHidden', { count: hiddenCount }) : t('shell.bots.manage')}
            aria-pressed={manage}
            onClick={() => setManage((m) => !m)}
          >
            {manage ? <Check size={14} strokeWidth={2.2} aria-hidden="true" /> : <span aria-hidden="true">{t('shell.bots.manage')}</span>}
            {!manage && hiddenWaiting && <span className="sb-wait sb-manage-dot" role="img" aria-label={t('shell.bots.hiddenWaiting')} />}
          </button>
        )}
      </div>
      {!teamOpen ? null : manage ? (
        <div className="sb-manage">
          <span className="sb-manage-hint">{t('shell.bots.manageHint')}</span>
          {all.map((b) => {
            const shown = bots.some((x) => x.name === b.name)
            return (
              <button
                key={b.name}
                type="button"
                role="checkbox"
                aria-checked={shown}
                aria-label={b.displayName}
                className="sb-row sb-check-row"
                onClick={() => setBotHidden(b.name, shown)}
              >
                <span className={shown ? 'sb-box is-on' : 'sb-box'}>{shown && <Check size={11} strokeWidth={3} aria-hidden="true" />}</span>
                <span className="sb-circle" style={{ width: 20, height: 20, background: botColor(b.name), color: 'var(--primary-foreground)' }} aria-hidden="true" />
                <span className="sb-check-name">{b.displayName}</span>
              </button>
            )
          })}
        </div>
      ) : (
        <>
          {bots.length === 0 && all.length > 0 && (
            <p className="sb-note" data-testid="team-empty">
              {t('shell.bots.allHidden')}{' '}
              <button type="button" className="sb-link" onClick={() => setManage(true)}>
                {t('manage.memory.show')}
              </button>
            </p>
          )}
          {bots.map((b) => (
            <BotBlock key={b.name} bot={b} open={open.includes(b.name)} onToggle={() => toggle(b.name)} onHide={() => setBotHidden(b.name, true)} items={items} activeSession={activeSession} />
          ))}
        </>
      )}
    </section>
  )
}

function BotBlock({ bot, open, onToggle, onHide, items, activeSession }: { bot: SidebarBot; open: boolean; onToggle: () => void; onHide: () => void; items: InboxItem[]; activeSession: string | null }) {
  const { t } = useT()
  const nav = useNav()
  const host = usePaneHost()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const menuItems: RowMenuItem[] = [
    { label: t('sessions.new'), icon: MessageSquarePlus, onSelect: () => host.open({ kind: 'chat', sessionId: '', profile: bot.name, title: t('sessions.new') }, { inPlace: true }) },
    { label: open ? t('shell.bots.hideChats') : t('shell.bots.showChats'), icon: ChevronRight, onSelect: onToggle },
    { label: t('shell.routes.sessions'), icon: List, onSelect: () => nav.openSessions?.(bot.name) },
    { label: t('shell.bots.botPage'), icon: Settings, onSelect: () => nav.openBot(bot.name) },
    { label: t('shell.bots.hide'), icon: EyeOff, separator: true, onSelect: onHide }
  ]
  const [reload, setReload] = useState(0)
  const { recent, total, more, loaded } = useBotSessions(bot.name, open, reload)
  const unread = useUnread()
  const waitingIds = new Set(items.filter((i) => i.kind === 'chat-approval' && i.who === bot.name && i.sessionId).map((i) => i.sessionId))
  return (
    <div
      className={open ? 'sb-bot is-open' : 'sb-bot'}
      onContextMenu={(e) => {
        if ((e.target as Element).closest('.sb-threads')) return
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY })
      }}
    >
      {menu && <RowContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
      <div className="sb-bot-row">
        <button type="button" className="sb-row sb-botbtn" data-life={bot.paused ? 'paused' : bot.asleep ? 'asleep' : undefined} aria-label={bot.displayName} onClick={() => (nav.openBotHome ? nav.openBotHome(bot.name) : nav.openBot(bot.name))}>
          <BotAvatar profile={bot.name} label={bot.displayName} size={26} state={bot.state} />
          <span className="sb-bot-text">
            <span className="sb-bot-name">{bot.displayName}</span>
            {bot.role && <span className="sb-bot-role">{bot.role}</span>}
          </span>
          {bot.waiting && <span className="sb-wait" role="img" aria-label={t('shell.bots.waitingOnMe')} />}
          {!open && unread.profiles.has(bot.name) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
          {/* keeps the chevron's place in the row; the toggle itself is the sibling button below (no button in a button) */}
          <span className="sb-chev-slot" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="sb-chev-btn"
          aria-expanded={open}
          aria-label={open ? t('shell.bots.hideChats') : t('shell.bots.showChats')}
          onClick={(e) => {
            e.stopPropagation()
            onToggle()
          }}
        >
          <ChevronRight className="sb-chev" size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div className="sb-threads">
          {groupByDate(recent).map((g) => (
            <div key={g.label} className="sb-group" role="group" aria-label={g.label}>
              <span className="sb-group-label">{g.label}</span>
              {g.rows.map((s) => (
                <Thread key={s.id} row={s} selected={activeSession !== null && (s.id === activeSession || !!s.lineage?.includes(activeSession))} waiting={waitingIds.has(s.id)} unread={unread.ids.has(s.id)} onChanged={() => setReload((n) => n + 1)} />
              ))}
            </div>
          ))}
          {loaded && recent.length === 0 && <span className="sb-note">{t('shell.bots.noChats')}</span>}
          <button type="button" className="sb-mini" onClick={() => nav.openSessions?.(bot.name)}>
            {t('shell.bots.allChats', { n: loaded ? `${total}${more ? '+' : ''}` : '…' })}
          </button>
        </div>
      )}
    </div>
  )
}

/** One conversation under a bot: opens in the active tab; right-click keeps the actions of the old session list. */
function Thread({ row, selected, waiting, unread, onChanged }: { row: SessionListItem; selected: boolean; waiting: boolean; unread: boolean; onChanged: () => void }) {
  const { t } = useT()
  const host = usePaneHost()
  const paneStore = usePaneStore()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!error) return
    const t = setTimeout(() => setError(null), 6000)
    return () => clearTimeout(t)
  }, [error])
  const profile = row.profile || 'default'
  const ids = new Set([row.id, ...(row.lineage ?? [])])
  const fail = (e: unknown) => setError(errorText(e) || t('manage.failed'))
  const rename = (raw: string) => {
    setRenaming(false)
    const title = raw.trim()
    if (!title || title === sessionTitle(row)) return
    for (const t of paneStore.getState().tabs) if (t.kind === 'chat' && ids.has(t.sessionId)) paneStore.retitle(t.id, title)
    void window.nisso.sessionUpdate(row.id, profile, { title }).then(onChanged, fail)
  }
  const items: RowMenuItem[] = [
    {
      label: t('sessions.openInTab'),
      icon: NEW_TAB_ICON,
      onSelect: () => host.open({ kind: 'chat', sessionId: row.id, profile, title: sessionTitle(row) })
    },
    row.pinned
      ? { label: t('sessions.unpin'), icon: PinOff, separator: true, onSelect: () => void window.nisso.sessionUpdate(row.id, profile, { pinned: false }).then(onChanged, fail) }
      : { label: t('sessions.pin'), icon: Pin, separator: true, onSelect: () => void window.nisso.sessionUpdate(row.id, profile, { pinned: true }).then(onChanged, fail) },
    { label: t('sessions.rename'), icon: Pencil, onSelect: () => setRenaming(true) },
    {
      label: t('common.delete'),
      icon: Trash2,
      confirm: t('sessions.confirmDelete'),
      separator: true,
      onSelect: () => void window.nisso.sessionDelete(row.id, profile).then(() => {
        paneStore.closeWhere((t) => t.kind === 'chat' && ids.has(t.sessionId))
        onChanged()
      }, fail)
    }
  ]
  const prev = previewLine(row) || row.preview?.trim().replace(/\s+/g, ' ') || ''
  return (
    <div
      onContextMenu={(e) => {
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY })
      }}
    >
      {renaming ? (
        <input
          className="sb-rename"
          aria-label={t('sessions.newTitle')}
          defaultValue={sessionTitle(row)}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') rename(e.currentTarget.value)
            if (e.key === 'Escape') setRenaming(false)
          }}
          onBlur={(e) => rename(e.currentTarget.value)}
        />
      ) : (
        <button
          type="button"
          className="sb-row sb-recent"
          aria-current={selected ? 'true' : undefined}
          title={prev || undefined}
          onClick={() => host.open({ kind: 'chat', sessionId: row.id, profile, title: sessionTitle(row) }, { inPlace: true, sameAs: row.lineage })}
        >
          <span className="sb-recent-title">{sessionTitle(row)}</span>
          {visibleSource(row) && <SourceIcon source={visibleSource(row)!} />}
          {unread && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
          {waiting && <span className="sb-wait" role="img" aria-label={t('shell.bots.waitsForYou')} />}
        </button>
      )}
      {error && (
        <p className="sb-note" role="alert">
          {error}
        </p>
      )}
      {menu && <RowContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
    </div>
  )
}
