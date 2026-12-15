import { Pencil, Pin, PinOff, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { BotAvatar } from '../bots/BotAvatar'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { usePaneStore } from '../pane/store'
import { useConversationDrag, useProjectMenu } from '../projects/conversationProject'
import { ProjectTag } from '../projects/ProjectTag'
import { useProjects } from '../projects/useProjects'
import { NEW_TAB_ICON, RowContextMenu, type RowMenuItem } from '../sessions/RowContextMenu'
import { previewLine, rowTime, sessionTitle, visibleSource } from '../sessions/SessionList'
import { SourceIcon } from '../sessions/SourceIcon'
import { errorText } from '../ui/errorText'
import { relativeTime } from '../ui/relativeTime'
import { usePaneHost } from './PaneHost'

interface Props {
  row: SessionListItem
  selected: boolean
  waiting?: boolean
  unread: boolean
  /** Shows the bot's picture, in this size. */
  avatar?: number
  /** A wider row on a page: the bot's picture first, with the last message and the time; `project`: with its project instead of the message. */
  detailed?: boolean | 'project'
  onChanged: () => void
}

/**
 * One conversation in the sidebar (recent ones, those of a bot or of a project): opens in the active tab, can be
 * dragged onto a project, and has the actions of the conversation list on the right button.
 */
export function SidebarConversation({ row, selected, waiting, unread, avatar, detailed, onChanged }: Props) {
  const { t } = useT()
  const host = usePaneHost()
  const nameOf = useBotNames()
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
  const { sessionIn } = useProjects()
  const projectMenu = useProjectMenu(fail)
  const dragConversation = useConversationDrag()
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
    ...projectMenu(row),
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
          className={detailed ? 'pj-row' : 'sb-row sb-recent'}
          aria-current={selected ? 'true' : undefined}
          title={prev || undefined}
          {...dragConversation(row)}
          onClick={() => host.open({ kind: 'chat', sessionId: row.id, profile, title: sessionTitle(row) }, { inPlace: true, sameAs: row.lineage })}
        >
          {detailed && <BotAvatar profile={profile} label={nameOf(profile)} size={detailed === 'project' ? 22 : 24} />}
          {detailed ? (
            <span className="pj-row-text">
              <span className={detailed === 'project' && !unread ? 'pj-row-name is-read' : 'pj-row-name'}>{sessionTitle(row)}</span>
              {prev && detailed !== 'project' && <span className="pj-row-sub">{prev}</span>}
            </span>
          ) : (
            <span className="sb-recent-title">{sessionTitle(row)}</span>
          )}
          {visibleSource(row) && <SourceIcon source={visibleSource(row)!} />}
          {unread && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
          {waiting && <span className="sb-wait" role="img" aria-label={t('shell.bots.waitsForYou')} />}
          {detailed === 'project' && (
            <span className="pj-row-project">
              <ProjectTag id={sessionIn(row)} />
            </span>
          )}
          {detailed && <span className="pj-row-time">{detailed !== 'project' ? rowTime(row.lastActive) : row.lastActive != null && relativeTime(row.lastActive)}</span>}
          {avatar && !detailed && (
            <span className="sb-recent-bot" title={nameOf(profile)}>
              <BotAvatar profile={profile} label={nameOf(profile)} size={avatar} />
            </span>
          )}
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
