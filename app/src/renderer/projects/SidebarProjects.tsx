import { ChevronRight, Plus } from 'lucide-react'
import { useEffect, useState, type DragEvent } from 'react'
import type { ProjectView } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import { useUnread } from '../sessions/unread'
import { useNav } from '../shell/Nav'
import { SidebarConversation } from '../shell/SidebarConversation'
import { errorText } from '../ui/errorText'
import { droppedConversation, isConversationDrag, moveConversation } from './conversationProject'
import { useFolderImport } from './migrateFolders'
import { openProjectDialog } from './ProjectDialog'
import { ProjectMark } from './ProjectMark'
import { useProjectItems } from './useProjectItems'
import { useProjects } from './useProjects'

const CLOSED_KEY = 'nisso.sidebar.projects'
/** Further ones are on the project's page. */
const SHOWN = 8

function readOpen(): boolean {
  try {
    return localStorage.getItem(CLOSED_KEY) !== '0'
  } catch {
    return true
  }
}

interface Props {
  /** The conversation in the active tab; null: the active tab is something else. */
  chat: { profile: string; id: string } | null
  /** A page is shown, not a tab. */
  isPage: boolean
  /** The conversations with a question to the owner. */
  waitingIds: ReadonlySet<string>
}

/** The active projects on top of the sidebar. The one that is being looked at shows its conversations. */
export function SidebarProjects({ chat, isPage, waitingIds }: Props) {
  const { t } = useT()
  const nav = useNav()
  const { enabled, projects, ofSession } = useProjects()
  const folders = useFolderImport()
  const [open, setOpen] = useState(readOpen)
  if (!enabled) return null
  const toggle = () => {
    setOpen(!open)
    try {
      localStorage.setItem(CLOSED_KEY, open ? '0' : '1')
    } catch {
      /* private mode: the choice just isn't remembered */
    }
  }
  const onPage = isPage && nav.route === 'project' ? nav.project : undefined
  const current = onPage ?? (chat ? ofSession(chat.profile, chat.id) : null)
  return (
    <section aria-label={t('projects.title')}>
      <div className="sb-proj-head">
        <button type="button" className="sb-proj-toggle" aria-expanded={open} aria-label={open ? t('projects.sidebar.hide') : t('projects.sidebar.show')} onClick={toggle}>
          <ChevronRight className="sb-chev" size={12} strokeWidth={2} aria-hidden="true" />
        </button>
        <button type="button" className="sb-link sb-proj-all" aria-current={isPage && nav.route === 'projects' ? 'page' : undefined} onClick={() => nav.navigate('projects')}>
          {t('projects.title')}
        </button>
        <button type="button" className="sb-proj-new" aria-label={t('projects.new')} title={t('projects.new')} onClick={() => openProjectDialog({ onSaved: (p) => nav.openProject?.(p.id) })}>
          <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
      {folders.state === 'waiting' && <p className="sb-note" role="status">{t('projects.sidebar.foldersWait')}</p>}
      {folders.state === 'failed' && (
        <p className="sb-note" role="status">
          {t('projects.sidebar.foldersFailed')}{' '}
          <button type="button" className="sb-link is-on" onClick={folders.retry}>
            {t('projects.sidebar.retry')}
          </button>
        </p>
      )}
      {open && projects.filter((p) => !p.archived).map((p) => <ProjectRow key={p.id} project={p} isOpen={p.id === current} isPage={p.id === onPage} chat={chat} waitingIds={waitingIds} />)}
    </section>
  )
}

function ProjectRow({ project, isOpen, isPage, chat, waitingIds }: Omit<Props, 'isPage'> & { project: ProjectView; isOpen: boolean; isPage: boolean }) {
  const { t } = useT()
  const nav = useNav()
  const [isOver, setOver] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 6000)
    return () => clearTimeout(timer)
  }, [error])
  const drop = {
    onDragOver: (e: DragEvent) => {
      if (!isConversationDrag(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setOver(true)
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      setOver(false)
      const key = droppedConversation(e)
      if (!key) return
      e.preventDefault()
      void moveConversation(key, project.id).catch((err) => setError(errorText(err)))
    }
  }
  return (
    <div>
      <button type="button" className={`sb-row sb-proj${isOver ? ' is-over' : ''}`} aria-current={isPage ? 'page' : undefined} onClick={() => nav.openProject?.(project.id)} {...drop}>
        <ProjectMark project={project} />
        <span className="sb-recent-title">{project.name}</span>
        {project.waiting > 0 && <span className="sb-wait" role="img" aria-label={t('projects.sidebar.waiting')} />}
      </button>
      {error && <p className="sb-note" role="alert">{error}</p>}
      {isOpen && <Conversations project={project} chat={chat} waitingIds={waitingIds} />}
    </div>
  )
}

function Conversations({ project, chat, waitingIds }: Omit<Props, 'isPage'> & { project: ProjectView }) {
  const { t } = useT()
  const nav = useNav()
  const unread = useUnread()
  const { items, failed: sources, reload } = useProjectItems(project)
  const rows = items?.sessions
  const failed = sources.includes('sessions')
  const isEmpty = !rows?.length
  return (
    <div className="sb-proj-chats">
      {rows?.slice(0, SHOWN).map((s) => (
        <SidebarConversation
          key={`${s.profile}:${s.id}`}
          row={s}
          selected={!!chat && s.profile === chat.profile && (s.id === chat.id || !!s.lineage?.includes(chat.id))}
          waiting={waitingIds.has(s.id)}
          unread={unread.ids.has(s.id)}
          avatar={16}
          onChanged={() => void reload()}
        />
      ))}
      {isEmpty && failed && <span className="sb-note">{t('projects.sidebar.chatsFailed')}</span>}
      {isEmpty && rows && !failed && <span className="sb-note">{t('projects.sidebar.noChats')}</span>}
      {rows && rows.length > SHOWN && (
        <button type="button" className="sb-mini" onClick={() => nav.openProject?.(project.id, 'sessions')}>
          {t('projects.sidebar.allChats', { n: rows.length })}
        </button>
      )}
    </div>
  )
}
