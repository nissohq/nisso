import { CalendarDays, CheckSquare, FileText, Folder, MessageSquare, Pencil, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Lang } from '../../shared/i18n'
import type { ProjectSource, TaskRow } from '../../shared/projects'
import { StartComposer } from '../chat/StartComposer'
import { whenText as runText } from '../cron/cronText'
import { nextRunAt } from '../cron/nextRun'
import { displayName } from '../docs/DocsList'
import { authorLabel, whenLabel } from '../docs/format'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { columnLabel } from '../kanban/Board'
import { useUnread } from '../sessions/unread'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { SidebarConversation } from '../shell/SidebarConversation'
import { whenText as taskText } from '../tasks/taskMeta'
import { pathParts, useDocsRoot } from './docsRoot'
import { openProjectDialog } from './ProjectDialog'
import { FailedLine, newestFirst, type TabProps } from './ProjectTabs'
import { useProjects } from './useProjects'
import { useKanban } from '../hooks/useKanban'

const SHOWN = 2

/** "All 6": in Hungarian the article before the number depends on how it is said. */
const isVowelNumber = (n: number): boolean => /^(5|1\d{3}$)/.test(String(n))

function Card({ title, icon: Icon, side, children }: { title: string; icon?: LucideIcon; side?: ReactNode; children: ReactNode }) {
  return (
    <section className="pj-card" aria-label={title}>
      <div className="pj-card-head">
        {Icon && <Icon size={16} strokeWidth={1.8} aria-hidden="true" />}
        <h2>{title}</h2>
        {side}
      </div>
      {children}
    </section>
  )
}

const needsOwner = (x: TaskRow): boolean => x.status === 'review' || x.status === 'blocked'
const rank = (x: TaskRow): number => (needsOwner(x) ? 0 : x.status === 'running' ? 1 : 2)

/** The project at a glance: start a conversation, the newest of everything, what it is about. */
export function ProjectOverview({ project, items, failed, reload }: TabProps) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nav = useNav()
  const host = usePaneHost()
  const nameOf = useBotNames()
  const unread = useUnread()
  const root = useDocsRoot()
  const { projectContext } = useProjects()
  const now = Date.now()
  const open = (tab: ProjectSource): void => nav.openProject?.(project.id, tab)

  /** The rows, or why there are none. */
  const body = (source: ProjectSource, empty: string, rows: ReactNode[]): ReactNode => (
    <>
      {failed.includes(source) && <FailedLine source={source} hasRows={rows.length > 0} onRetry={reload} />}
      {rows}
      {items && rows.length === 0 && !failed.includes(source) && <p className="pj-card-empty">{empty}</p>}
    </>
  )
  const kanban = useKanban()
  const sessions = newestFirst(items?.sessions ?? [])
  const tasks = (items?.tasks ?? []).filter((x) => x.status !== 'done').sort((a, b) => rank(a) - rank(b))
  // The newest documents; folders where there are too few of them.
  const docs = [...(items?.docs ?? [])].sort((a, b) => Number(a.isDir) - Number(b.isDir) || (b.mtime ?? 0) - (a.mtime ?? 0))
  const runs = (items?.jobs ?? [])
    .flatMap((job) => {
      const at = job.enabled ? nextRunAt(job, now) : null
      return at ? [{ job, at }] : []
    })
    .sort((a, b) => a.at - b.at)
  const taskSub = (x: TaskRow): string => {
    if (needsOwner(x)) return t('projects.overview.needsYou')
    return [x.assignee && nameOf(x.assignee), x.status === 'running' ? taskText(x, now, t, lang) : columnLabel(x.status, t)].filter(Boolean).join(', ')
  }
  const count = (tab: ProjectSource, n: number): ReactNode => (
    <button type="button" className="pj-card-more" aria-label={t('projects.overview.all', { n })} onClick={() => open(tab)}>
      {n}
    </button>
  )

  return (
    <div className="pj-over">
      <div className="pj-over-main">
        {!project.archived && <StartComposer project={project.id} placeholder={t('projects.overview.placeholder')} />}
        <Card
          title={t('projects.tab.sessions')}
          icon={MessageSquare}
          side={
            sessions.length > SHOWN && (
              <button type="button" className="pj-card-more" onClick={() => open('sessions')}>
                {isVowelNumber(sessions.length) ? t('projects.overview.allVowel', { n: sessions.length }) : t('projects.overview.all', { n: sessions.length })}
              </button>
            )
          }
        >
          {body('sessions', t('projects.empty.sessions'), sessions.slice(0, SHOWN).map((s) => (
            <SidebarConversation key={`${s.profile}:${s.id}`} row={s} selected={false} unread={unread.ids.has(s.id)} detailed onChanged={() => void reload()} />
          )))}
        </Card>
        <div className="pj-over-pair">
          {kanban && <Card title={t('projects.tab.tasks')} icon={CheckSquare} side={items && items.tasks.length > 0 && count('tasks', items.tasks.length)}>
            {body('tasks', items?.tasks.length ? t('projects.overview.noneOpen') : t('projects.empty.tasks'), tasks.slice(0, SHOWN).map((x) => (
              <button key={`${x.board}:${x.id}`} type="button" className="pj-row" onClick={() => host.openTask(x.board, x.id)}>
                <span className={`kanban-col-dot kanban-col-dot-${x.status}`} aria-hidden="true" />
                <span className="pj-row-text">
                  <span className="pj-row-name">{x.title}</span>
                  <span className="pj-row-sub">{taskSub(x)}</span>
                </span>
              </button>
            )))}
          </Card>}
          <Card title={t('projects.tab.docs')} icon={FileText} side={items && items.docs.length > 0 && count('docs', items.docs.length)}>
            {body('docs', t('projects.empty.docs'), docs.slice(0, SHOWN).map((d) => {
              const DocIcon = d.isDir ? Folder : FileText
              return (
                <button key={d.path} type="button" className="pj-row" onClick={() => (d.isDir ? open('docs') : nav.openFile(d.path))}>
                  <DocIcon className="pj-row-ico" size={15} strokeWidth={1.8} aria-hidden="true" />
                  <span className="pj-row-text">
                    <span className="pj-row-name">{displayName(d).name}</span>
                    <span className="pj-row-sub">{d.isDir ? (d.sizeLabel ?? '') : `${authorLabel(d.author, nameOf, t)}, ${whenLabel(d.mtime, t, lang, now)}`}</span>
                  </span>
                </button>
              )
            }))}
          </Card>
        </div>
      </div>
      <div className="pj-over-side">
        <section className="pj-card pj-about" aria-label={t('projects.dialog.description')}>
          <div className="pj-about-head">
            <h2>{t('projects.dialog.description')}</h2>
            <button type="button" className="pj-more" aria-label={t('projects.overview.editDescription')} onClick={() => openProjectDialog({ project })}>
              <Pencil size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          <p className={project.description ? 'pj-about-text' : 'pj-about-text is-none'}>{project.description || t('projects.overview.noDescription')}</p>
          {projectContext && <p className="pj-about-note">{t('projects.overview.descriptionNote')}</p>}
        </section>
        <Card title={t('projects.overview.nextRuns')} icon={CalendarDays}>
          {body('jobs', t('projects.overview.noRuns'), runs.slice(0, SHOWN).map(({ job, at }) => (
            <button key={`${job.profile}:${job.id}`} type="button" className="pj-row" onClick={() => open('jobs')}>
              <span className="pj-row-text">
                <span className="pj-row-name">{job.name || job.id}</span>
                <span className="pj-row-sub">{`${nameOf(job.profile)}, ${runText(at, now, t, lang)}`}</span>
              </span>
            </button>
          )))}
        </Card>
        <button type="button" className="pj-card pj-folder" onClick={() => open('docs')}>
          <Folder size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="pj-row-text">
            <span className="pj-row-name">{t('projects.overview.folder')}</span>
            <span className="pj-row-sub">{[...pathParts(root, t('docs.page.title')), ...project.folder.split('/')].join(' / ')}</span>
          </span>
        </button>
      </div>
    </div>
  )
}
