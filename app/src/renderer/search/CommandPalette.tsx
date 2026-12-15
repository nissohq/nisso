import { Bot, Clock, File, Folder, KanbanSquare, MessageSquare, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import type { ProjectView } from '../../shared/projects'
import { BotAvatar } from '../bots/BotAvatar'
import { useDocsRoot } from '../projects/docsRoot'
import { ProjectMark } from '../projects/ProjectMark'
import { ProjectTag } from '../projects/ProjectTag'
import { useProjects } from '../projects/useProjects'
import { useNav } from '../shell/Nav'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { readRecents, pushRecent } from './recents'
import type { SearchGroup, SearchItem, SearchKind } from './types'
import { useQuickSearch } from './useQuickSearch'
import './search.css'

const ICONS: Record<Exclude<SearchKind, 'project'>, typeof Search> = {
  page: Folder,
  session: MessageSquare,
  bot: Bot,
  cron: Clock,
  task: KanbanSquare,
  file: File
}

/** Window event that opens the palette (the sidebar's Search row), same as Cmd+K. */
export const OPEN_QUICK_SEARCH = 'nisso:open-quick-search'

/** Cmd+K opens the palette from anywhere (not on the phone); the host owns the open state and the focus return. */
export function QuickSearchHost() {
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (isMobile()) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      // Cmd+K only: Ctrl+K is readline's kill-line in the composer. Text inputs may still open it.
      if (e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => {
          if (!o) opener.current = document.activeElement as HTMLElement | null
          return !o
        })
      }
    }
    const onOpen = () => {
      opener.current = document.activeElement as HTMLElement | null
      setOpen(true)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_QUICK_SEARCH, onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_QUICK_SEARCH, onOpen)
    }
  }, [])
  const close = useCallback(() => {
    setOpen(false)
    const el = opener.current
    opener.current = null
    // after the dialog unmounts, so the focus is not stolen back by it
    setTimeout(() => el?.focus?.(), 0)
  }, [])
  return open ? <CommandPalette onClose={close} /> : null
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const { t } = useT()
  const nav = useNav()
  const host = useOptionalPaneHost()
  const [query, setQuery] = useState('')
  const [recents] = useState(readRecents)
  const [sel, setSel] = useState(0)
  const groups: SearchGroup[] = useQuickSearch(query)
  const { enabled: hasProjects, projects, byId, sessionIn, taskIn } = useProjects()
  const root = useDocsRoot()
  /** The project that a found thing is in. */
  const projectOf = ({ target: x }: SearchItem): ProjectView | null => {
    if (!hasProjects) return null
    if (x.type === 'session') return byId(sessionIn(x))
    if (x.type === 'task') return byId(taskIn(x.board, x.id))
    if (x.type === 'file') return (root && projects.find((p) => x.path.startsWith(`${root}/${p.folder}/`))) || null
    return null
  }
  const searching = query.trim() !== ''
  const shown: SearchGroup[] = useMemo(
    () => {
      if (searching) return groups
      const left = recents.flatMap((i) => {
        if (i.target.type !== 'project') return [i]
        const project = hasProjects ? byId(i.target.id) : null
        return project ? [{ ...i, title: project.name }] : []
      })
      return left.length ? [{ id: 'page', label: t('search.recents'), items: left }] : []
    },
    [searching, groups, recents, hasProjects, byId, t]
  )
  const flat = useMemo(() => shown.flatMap((g) => g.items), [shown])
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => setSel(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [sel, flat])

  const open = (item: SearchItem, newColumn: boolean) => {
    pushRecent(item)
    const t = item.target
    switch (t.type) {
      case 'page':
        nav.navigate(t.route)
        break
      case 'project':
        nav.openProject?.(t.id)
        break
      case 'session':
        if (newColumn && host) host.open({ kind: 'chat', sessionId: t.id, profile: t.profile, title: item.title }, { newColumn: true })
        else nav.openSession(t.id, t.profile)
        break
      case 'bot':
        nav.openBot(t.name)
        break
      case 'cron':
        nav.navigate('cron')
        break
      case 'task':
        if (newColumn && host) host.open({ kind: 'task', board: t.board, taskId: t.id, title: item.title }, { newColumn: true })
        else host?.openTask(t.board, t.id)
        break
      case 'file':
        nav.openFile(t.path)
        break
    }
    onClose()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (flat.length) setSel((s) => (s + 1) % flat.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (flat.length) setSel((s) => (s - 1 + flat.length) % flat.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = flat[sel]
      if (item) open(item, e.metaKey || e.ctrlKey)
    }
  }

  let idx = -1
  return (
    <div className="qs-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="qs-card" role="dialog" aria-modal="true" aria-label={t('search.dialog')} onKeyDown={onKeyDown}>
        <input
          className="qs-input"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('search.placeholder')}
          role="combobox"
          aria-expanded="true"
          aria-controls="qs-list"
          aria-activedescendant={flat[sel] ? `qs-${sel}` : undefined}
        />
        <div className="qs-list" id="qs-list" role="listbox" ref={listRef}>
          {shown.map((g) => (
            <div key={g.id + g.label} className="qs-group" role="group" aria-label={g.label}>
              <div className="qs-group-head">{g.label}</div>
              {g.items.map((item) => {
                idx++
                const i = idx
                const Icon = item.kind === 'project' ? Folder : ICONS[item.kind]
                const own = item.target.type === 'project' ? byId(item.target.id) : null
                const project = projectOf(item)
                const hint = own ? t(own.archived ? 'search.projectArchived' : 'search.project') : item.hint
                return (
                  <div
                    key={item.key}
                    id={`qs-${i}`}
                    role="option"
                    aria-selected={i === sel}
                    className={i === sel ? 'qs-row on' : 'qs-row'}
                    onMouseMove={() => setSel(i)}
                    onClick={(e) => open(item, e.metaKey || e.ctrlKey)}
                  >
                    {own ? (
                      <ProjectMark project={own} size={18} />
                    ) : hasProjects && item.target.type === 'session' ? (
                      <BotAvatar profile={item.target.profile} label={item.hint ?? ''} size={18} />
                    ) : (
                      <Icon size={15} aria-hidden="true" />
                    )}
                    <span className="qs-title">{item.title}</span>
                    {project ? (
                      <span className="qs-hint">
                        <ProjectTag id={project.id} />
                      </span>
                    ) : (
                      hint && <span className="qs-hint">{hint}</span>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
          {searching && flat.length === 0 && <div className="qs-empty">{t('search.noResults')}</div>}
        </div>
        <div className="qs-foot">{t('search.hints')}</div>
      </div>
    </div>
  )
}
