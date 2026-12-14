import { useCallback, useState } from 'react'
import type { SessionListItem } from '../../../../shared/chat'
import { ChatView } from '../../../chat/ChatView'
import { loadLast, remember } from '../../../sessions/lastSession'
import { rowTime, SessionList, sessionTitle } from '../../../sessions/SessionList'
import { useOptionalPaneHost } from '../../../shell/PaneHost'
import { useT } from '../../../i18n/I18nProvider'

/** The bar over the chat (BotDetail mockup): title, a short line, "Open in a new tab". */
export function ChatHead({ title, sub, session }: { title: string; sub: string; session: SessionListItem | null }) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  return (
    <div className="bp-chat-head">
      <b className="bp-chat-title">{title}</b>
      {sub && <span className="bp-chat-sub">{sub}</span>}
      {host && session && (
        <button type="button" className="bp-chat-open" onClick={() => host.open({ kind: 'chat', title, sessionId: session.id, profile: session.profile || 'default' })}>
          {t('sessions.openInTab')}
        </button>
      )}
    </div>
  )
}

interface Props {
  bot: string
  displayName: string
}

/** Conversations: the session list next to the chat (search + "+", two-line rows), as the BotDetail mockup draws it. */
export function ConversationsSection({ bot, displayName }: Props) {
  const { t } = useT()
  // null = new conversation, undefined = not decided yet.
  const [sel, setSel] = useState<string | null | undefined>(undefined)
  const [reload, setReload] = useState(0)
  const [rows, setRows] = useState<SessionListItem[]>([])
  const [picked, setPicked] = useState<SessionListItem | null>(null)
  const selected = sel === undefined ? loadLast()[bot] ?? null : sel

  const choose = useCallback((id: string | null, profile?: string, row?: SessionListItem) => {
    setSel(id)
    setPicked(row ?? null)
    if (id && profile) remember(profile, id)
  }, [])

  const onLoaded = useCallback(
    (list: SessionListItem[]) => {
      setRows(list)
      if (list.length === 0) return
      setSel((s) => {
        if (s !== undefined) return s
        const last = loadLast()[bot]
        if (last && list.some((r) => r.id === last)) return s
        return list[0].id
      })
    },
    [bot]
  )

  const onCreated = useCallback(
    (id: string) => {
      choose(id, bot)
      setReload((n) => n + 1)
    },
    [bot, choose]
  )

  const row = selected ? (picked?.id === selected ? picked : rows.find((r) => r.id === selected) ?? null) : null
  const title = selected ? (row ? sessionTitle(row) : t('bots.row.chat')) : t('sessions.new')
  const sub = [displayName, row ? rowTime(row.lastActive) : ''].filter(Boolean).join(' · ')

  return (
    <div className="bots-body bp-conv">
      <SessionList
        key={`${bot}:chat`}
        variant="bot"
        profile={bot}
        selectedId={selected}
        reloadToken={reload}
        onLoaded={onLoaded}
        onSelect={(id, p, r) => choose(id, p, r)}
        onNew={() => choose(null)}
      />
      <div className="sessions-chat bp-chat">
        <ChatHead title={title} sub={sub} session={row} />
        <ChatView headless key={`${bot}:chat`} storedId={selected} profile={bot} displayName={displayName} onCreated={onCreated} />
      </div>
    </div>
  )
}
