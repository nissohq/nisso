import { SquarePen, SquareArrowOutUpRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EdgeTarget } from '../../shared/edge'
import { countsTowardBadge, type InboxItem } from '../../shared/inbox'
import { BotAvatar } from '../bots/BotAvatar'
import { ChatView } from '../chat/ChatView'
import { useT } from '../i18n/I18nProvider'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import type { SidebarBot } from '../shell/useSidebarBots'
import { EdgeHead } from './EdgeHead'
import { lastSession, pickSession, waitingSession } from './pickSession'

/** A message that was not sent yet, and the conversation it was written in. */
export interface EdgeDraft {
  session: string | null
  text: string
}

interface Shown {
  id: string | null
  view: number
  /** The text its composer starts with. */
  text?: string
}

interface Props {
  bot: SidebarBot
  isOpen: boolean
  items: InboxItem[]
  inboxLoaded: boolean
  draft?: EdgeDraft
  /** Another view takes the window's place. */
  onLeave: (draft: EdgeDraft | null) => void
}

const nowS = (): number => Math.floor(Date.now() / 1000)
const composerOf = (el: HTMLElement | null): HTMLTextAreaElement | null => el?.querySelector<HTMLTextAreaElement>('textarea.composer-input') ?? null
/** A half-written message, or a file waiting to be sent. */
const unsent = (el: HTMLElement | null): boolean => !!composerOf(el)?.value.trim() || !!el?.querySelector('.composer-chip')

const statusKey = (b: SidebarBot) =>
  b.paused ? 'edge.status.paused' : b.waiting ? 'edge.status.waiting' : b.state === 'working' ? 'edge.status.working' : 'edge.status.idle'

/** What is too much for the small window opens in Nisso's own. */
function useInApp(current: EdgeTarget, startNew: () => void): { nav: Nav; host: PaneHost } {
  const ref = useRef(current)
  ref.current = current
  const newRef = useRef(startNew)
  newRef.current = startNew
  return useMemo(() => {
    const open = (t: EdgeTarget) => void window.nisso.edgeOpenInApp(t)
    // Places without a target of their own: the conversation opens there, and the owner goes on from it.
    const here = () => open(ref.current)
    return {
      nav: {
        route: 'home',
        navigate: here,
        openSession: (id, profile = 'default') => open({ kind: 'session', id, profile }),
        openBot: here,
        openProject: here,
        openFile: (path) => open({ kind: 'file', path }),
        consumeReveal: () => {}
      },
      host: {
        openItem: (key) => open({ kind: 'item', key }),
        openTask: (board, taskId) => open({ kind: 'task', board, taskId }),
        open: (tab) => {
          if (tab.kind === 'file') open({ kind: 'file', path: tab.path })
          else if (tab.kind === 'item') open({ kind: 'item', key: tab.itemKey })
          else if (tab.kind === 'task') open({ kind: 'task', board: tab.board, taskId: tab.taskId })
          else if (tab.kind === 'chat' && !tab.sessionId) newRef.current() // `/new`
          else if (tab.kind === 'chat') open({ kind: 'session', id: tab.sessionId, profile: tab.profile })
          else if (tab.kind === 'url') void window.nisso.openExternal(tab.url)
          else here()
        },
        close: () => {},
        selectedKey: null
      }
    }
  }, [])
}

/** A bot's conversation in the small window. */
export function EdgeChat({ bot, isOpen, items, inboxLoaded, draft: kept, onLeave }: Props) {
  const { t } = useT()
  const root = useRef<HTMLElement>(null)
  /** undefined: not chosen yet. `view` changes when another conversation takes its place, not when a new one gets its id. */
  const [shown, setShown] = useState<Shown | undefined>(() => (kept ? { id: kept.session, view: 0, text: kept.text } : undefined))
  const show = (id: string | null, text?: string) => setShown((s) => ({ id, view: (s?.view ?? 0) + 1, text }))
  /** What was typed comes along. */
  const startNew = () => show(null, composerOf(root.current)?.value)

  const itemsRef = useRef(items)
  itemsRef.current = items
  useEffect(() => {
    if (shown || !inboxLoaded) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sessions({ profile: bot.name, offset: 0 }))
      .catch(() => [])
      .then((rows) => live && show(pickSession(bot.name, itemsRef.current, Array.isArray(rows) ? rows : [], nowS())))
    return () => {
      live = false
    }
  }, [shown, inboxLoaded, bot.name])

  // Opened again: a question that came meanwhile comes first, then a conversation the owner went on with elsewhere;
  // neither in place of something that was not sent yet.
  const shownRef = useRef(shown)
  shownRef.current = shown
  const closedAt = useRef<number | null>(null)
  useEffect(() => {
    if (!isOpen) {
      closedAt.current = nowS()
      return
    }
    const since = closedAt.current
    closedAt.current = null
    if (since === null || !shownRef.current || unsent(root.current)) return
    const waiting = waitingSession(bot.name, itemsRef.current, nowS())
    if (waiting) {
      if (waiting !== shownRef.current.id) show(waiting)
      return
    }
    let live = true
    const { view } = shownRef.current
    Promise.resolve()
      .then(() => window.nisso.sessions({ profile: bot.name, offset: 0 }))
      .then((rows) => {
        const last = lastSession(Array.isArray(rows) ? rows : [])
        const now = shownRef.current
        if (live && last && (last.lastActive ?? 0) > since && now?.view === view && now.id !== last.id && !unsent(root.current)) show(last.id)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [isOpen, bot.name])

  useEffect(() => {
    const focus = () => composerOf(root.current)?.focus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [])

  const leave = useRef(() => {})
  leave.current = () => {
    const text = composerOf(root.current)?.value ?? ''
    onLeave(text.trim() ? { session: shown?.id ?? null, text } : null)
  }
  useLayoutEffect(() => {
    const el = root.current
    return () => {
      // The node is still in place while its effects are undone.
      root.current = el
      leave.current()
    }
  }, [])

  const target: EdgeTarget = { kind: 'session', id: shown?.id ?? '', profile: bot.name }
  const { nav, host } = useInApp(target, startNew)
  const elsewhere = items.filter((i) => i.who === bot.name && countsTowardBadge(i, nowS()) && !(i.sessionId && i.sessionId === shown?.id)).length
  return (
    <section ref={root} className="edge-chat" aria-label={bot.displayName}>
      <EdgeHead icon={<BotAvatar profile={bot.name} label={bot.displayName} size={34} />} title={bot.displayName} sub={t(statusKey(bot))}>
        <button type="button" className="edge-icon" aria-label={t('sessions.new')} title={t('sessions.new')} onClick={startNew}>
          <SquarePen size={15} strokeWidth={1.7} aria-hidden="true" />
        </button>
        <button type="button" className="edge-icon" aria-label={t('edge.openInApp')} title={t('edge.openInApp')} onClick={() => void window.nisso.edgeOpenInApp(target)}>
          <SquareArrowOutUpRight size={15} strokeWidth={1.7} aria-hidden="true" />
        </button>
      </EdgeHead>
      {elsewhere > 0 && shown && (
        <button type="button" className="edge-more" onClick={() => void window.nisso.edgeToggle({ kind: 'inbox' })}>
          {t('edge.elsewhere', { count: elsewhere })}
        </button>
      )}
      {shown && (
        <NavProvider value={nav}>
          <PaneHostProvider value={host}>
            <ChatView
              key={shown.view}
              storedId={shown.id}
              profile={bot.name}
              displayName={bot.displayName}
              small
              draft={shown.text}
              onCreated={(id) => setShown((s) => (s?.view === shown.view ? { ...s, id } : s))}
            />
          </PaneHostProvider>
        </NavProvider>
      )}
    </section>
  )
}
