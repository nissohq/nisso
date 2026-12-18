import { useState } from 'react'
import { Code, Columns2, FileText, Globe, Image as ImageIcon, Inbox, MessageSquare, Plus, SquareKanban, X, type LucideIcon } from 'lucide-react'
import { MAX_COLUMNS, usePane, type PaneTab } from '../pane/store'
import { useT } from '../i18n/I18nProvider'
import { useNewChatBot } from '../hooks/usePrimaryBot'
import { useUnread } from '../sessions/unread'

const KIND_ICON: Record<PaneTab['kind'], LucideIcon> = {
  chat: MessageSquare,
  file: FileText,
  image: ImageIcon,
  url: Globe,
  snippet: Code,
  item: Inbox,
  task: SquareKanban
}

const DND = 'application/x-nisso-tab'

interface Props {
  tabs: PaneTab[]
  /** The tab this strip's column shows (null: the section page is shown). */
  activeId: string | null
  /** The column the strip belongs to (drag-and-drop target); absent for the flat strip. */
  columnId?: string
  /** This column has focus (only meaningful with more than one column). */
  focused?: boolean
  className?: string
}

/**
 * A browser-style tab strip: icon, title, close (×). ⌘-click moves a tab into a new column, middle-click closes it,
 * a tab can be dragged onto another column's strip or onto the split button. "+" opens a new conversation here;
 * the split button opens the shown tab (or a new conversation) in a new column to the right.
 */
export function TabStrip({ tabs, activeId, columnId, focused = true, className = '' }: Props) {
  const { t } = useT()
  const pane = usePane()
  const NEW_CHAT = { kind: 'chat', title: t('shell.newChat'), sessionId: '', profile: useNewChatBot() } as const
  const unread = useUnread()
  const [dropping, setDropping] = useState(false)
  const canSplit = pane.columns.length < MAX_COLUMNS

  const splitOrNew = (tabId: string | null) => {
    if (tabId && pane.split(tabId)) return
    if (tabId) pane.focus(tabId)
    pane.open(NEW_CHAT, { newColumn: true })
  }
  const dragged = (e: React.DragEvent) => (e.dataTransfer.types.includes(DND) ? e.dataTransfer.getData(DND) || 'pending' : null)

  return (
    <div
      className={`pane-tabs ${className}${dropping ? ' pane-tabs-drop' : ''}${focused ? '' : ' pane-tabs-unfocused'}`}
      role="tablist"
      aria-label={t('shell.tabs.list')}
      onDragOver={(e) => {
        if (!columnId || !dragged(e)) return
        e.preventDefault()
        setDropping(true)
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        setDropping(false)
        const id = e.dataTransfer.getData(DND)
        if (!columnId || !id) return
        e.preventDefault()
        pane.moveTab(id, columnId)
      }}
    >
      {tabs.map((tab) => {
        const Icon = KIND_ICON[tab.kind]
        const active = tab.id === activeId
        return (
          <div
            key={tab.id}
            role="tab"
            aria-label={tab.title}
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            className={active ? 'pane-tab pane-tab-active' : 'pane-tab'}
            title={t('shell.tabs.moveHint', { title: tab.title })}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DND, tab.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onClick={(e) => (e.metaKey ? splitOrNew(tab.id) : pane.focus(tab.id))}
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              pane.close(tab.id)
            }}
          >
            <Icon className="pane-tab-icon" size={14} strokeWidth={1.6} aria-hidden="true" />
            <span className="pane-tab-title">{tab.title}</span>
            {tab.kind === 'chat' && !active && unread.ids.has(tab.sessionId) && <span className="unread-dot" role="img" aria-label={t('shell.sidebar.newReply')} />}
            <button
              type="button"
              className="pane-tab-close"
              aria-label={t('shell.tabs.close', { title: tab.title })}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation()
                pane.close(tab.id)
              }}
            >
              <X size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        )
      })}
      <button
        type="button"
        className="pane-tab-new"
        aria-label={t('shell.tabs.new')}
        title={t('shell.tabs.new')}
        onClick={() => {
          if (activeId) pane.focus(activeId)
          pane.open(NEW_CHAT)
        }}
      >
        <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
      </button>
      <span className="pane-tabs-fill" />
      {canSplit && (
        <button
          type="button"
          className="pane-tab-split"
          aria-label={t('shell.tabs.split')}
          title={t('shell.tabs.splitHint')}
          onClick={() => splitOrNew(activeId)}
          onDragOver={(e) => dragged(e) && e.preventDefault()}
          onDrop={(e) => {
            const id = e.dataTransfer.getData(DND)
            if (!id) return
            e.preventDefault()
            e.stopPropagation()
            setDropping(false)
            splitOrNew(id)
          }}
        >
          <Columns2 size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
