import { AppWindow, CalendarClock, ChevronRight, FileText, ListChecks, MessageSquare, Plus, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { ProjectSource, ProjectView } from '../../../shared/projects'
import { whenLabel } from '../../apps/appsUtil'
import { CronDialog } from '../../cron/CronDialog'
import { CronList } from '../../cron/CronList'
import { useCronJobs } from '../../cron/useCronJobs'
import { useBotNames } from '../../hooks/useBotNames'
import { useT } from '../../i18n/I18nProvider'
import { setArchived, ProjectMenu } from '../../projects/ProjectMenu'
import { ProjectMark } from '../../projects/ProjectMark'
import { DocsTab, FailedLine, newestFirst, SessionsTab, Tab, TasksTab, type TabProps } from '../../projects/ProjectTabs'
import { useProjectItems } from '../../projects/useProjectItems'
import { refreshProjects } from '../../projects/useProjects'
import { useUnread } from '../../sessions/unread'
import { useNav } from '../../shell/Nav'
import { SidebarConversation } from '../../shell/SidebarConversation'
import { BackBar } from '../BackBar'
import { cronRoute } from '../CronScreen'
import { useResumeKey } from '../resume'
import { backTo, projectsRoute, pushRoute } from '../routes'
import { useKanban } from '../../hooks/useKanban'

const PARTS: readonly { id: ProjectSource; Icon: LucideIcon; labelKey: string }[] = [
  { id: 'sessions', Icon: MessageSquare, labelKey: 'projects.tab.sessions' },
  { id: 'docs', Icon: FileText, labelKey: 'projects.tab.docs' },
  { id: 'tasks', Icon: ListChecks, labelKey: 'projects.tab.tasks' },
  { id: 'jobs', Icon: CalendarClock, labelKey: 'projects.tab.jobs' },
  { id: 'apps', Icon: AppWindow, labelKey: 'projects.tab.apps' }
]
const LATEST = 2

/** One project; `path`: the part of it that is open, and the folders under its documents. */
export function ProjectScreen({ project, path }: { project: ProjectView; path: string[] }) {
  const { items, failed, reload } = useProjectItems(project)
  const resumeKey = useResumeKey()
  const seen = useRef(resumeKey)
  useEffect(() => {
    if (seen.current !== resumeKey) void reload()
    seen.current = resumeKey
  }, [resumeKey, reload])
  const make = useRef<(() => void) | null>(null)
  const part = PARTS.find((x) => x.id === path[0])
  const props: TabProps = { project, items, failed, reload, make }
  return part ? <Part {...props} part={part} folders={part.id === 'docs' ? path.slice(1) : []} /> : <Overview {...props} />
}

function useNewSession(project: ProjectView): () => void {
  const nav = useNav()
  return () => nav.openSession('', undefined, undefined, undefined, { project: project.id })
}

function Overview({ project, items, failed, reload }: TabProps) {
  const { t } = useT()
  const unread = useUnread()
  const kanban = useKanban()
  const newSession = useNewSession(project)
  const latest = newestFirst(items?.sessions ?? []).slice(0, LATEST)
  const isShort = failed.includes('sessions')
  return (
    <>
      <BackBar label={t('projects.title')} isNamed onBack={() => backTo(projectsRoute())}>
        <ProjectMenu project={project} />
      </BackBar>
      <div className="m-pj">
        <div className="m-pj-head">
          <ProjectMark project={project} size={36} />
          <h1>{project.name}</h1>
        </div>
        {project.description.trim() && <p className="m-pj-about">{project.description.trim()}</p>}
        {project.archived ? (
          <div className="m-pj-archived">
            <span>{t('projects.archivedNote')}</span>
            <button type="button" className="m-btn" onClick={() => void setArchived(project, false, t('manage.failed'))}>{t('projects.menu.restore')}</button>
          </div>
        ) : (
          <button type="button" className="m-btn m-pj-new" onClick={newSession}>{t('projects.phone.newSession')}</button>
        )}
        <nav className="m-more" aria-label={t('projects.tab.label')}>
          {PARTS.filter((x) => kanban || x.id !== 'tasks').map(({ id, Icon, labelKey }) => (
            <button key={id} type="button" className="m-more-row" onClick={() => pushRoute(projectsRoute(project.id, id))}>
              <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
              <span className="m-more-label">
                {t(labelKey)} <span className="m-pj-n">{project.counts[id]}</span>
              </span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          ))}
        </nav>
        {(latest.length > 0 || isShort) && (
          <section className="pj-card" aria-labelledby="m-pj-latest">
            <div className="pj-card-head">
              <h2 id="m-pj-latest">{t('projects.phone.latest')}</h2>
            </div>
            {isShort && <FailedLine source="sessions" hasRows={latest.length > 0} onRetry={reload} />}
            {latest.map((s) => (
              <SidebarConversation key={`${s.profile}:${s.id}`} row={s} selected={false} unread={unread.ids.has(s.id)} detailed onChanged={() => void reload()} />
            ))}
          </section>
        )}
      </div>
    </>
  )
}

/** What the bar's button makes. Documents are written on the computer only, and apps are made by bots. */
const NEW_KEYS: Partial<Record<ProjectSource, string>> = { sessions: 'projects.make.session', tasks: 'projects.make.task', jobs: 'pages.cron.new' }

function Part({ part, folders, ...props }: TabProps & { part: (typeof PARTS)[number]; folders: string[] }) {
  const { t } = useT()
  const { project, make } = props
  const newSession = useNewSession(project)
  const title = t(part.labelKey)
  const newKey = project.archived ? undefined : NEW_KEYS[part.id]
  const docs = (names: string[]) => projectsRoute(project.id, 'docs', ...names)
  // From a folder to the one that it is in.
  const up = folders.length > 0 ? { label: folders.at(-2) ?? title, to: docs(folders.slice(0, -1)) } : { label: project.name, to: projectsRoute(project.id) }
  const body: Record<ProjectSource, () => ReactNode> = {
    sessions: () => <SessionsTab {...props} />,
    docs: () => <DocsTab key={folders.join('/')} {...props} place={{ names: folders, onOpen: (names) => pushRoute(docs(names)) }} />,
    tasks: () => <TasksTab {...props} />,
    jobs: () => <Jobs {...props} />,
    apps: () => <Apps {...props} />
  }
  return (
    <>
      <BackBar label={up.label} isNamed onBack={() => backTo(up.to)}>
        {newKey && (
          <button type="button" className="m-bar-btn" aria-label={t(newKey)} onClick={() => (make.current ?? newSession)()}>
            <Plus size={22} strokeWidth={1.9} aria-hidden="true" />
          </button>
        )}
      </BackBar>
      <div className={part.id === 'tasks' ? 'm-pj m-tasks' : 'm-pj'}>
        <h1 className="m-title">{folders.at(-1) ?? title}</h1>
        {body[part.id]()}
      </div>
    </>
  )
}

/** The jobs as in the phone's own list of them; each opens on its own screen there. */
function Jobs({ project, items, failed, reload, make }: TabProps) {
  const { t } = useT()
  const [isNew, setNew] = useState(false)
  useImperativeHandle(make, () => () => setNew(true))
  const closeNew = useCallback(() => setNew(false), [])
  const again = useCallback(() => void reload(), [reload])
  const { jobs, runs, now, notice, toggle } = useCronJobs({ jobs: items?.jobs ?? null, reload: again, needsRuns: false })
  return (
    <>
      {notice && <div className={`cs-note${notice.ok ? ' ok' : ' bad'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</div>}
      <Tab source="jobs" items={items} failed={failed} reload={reload} empty={t('projects.empty.jobs')}>
        <CronList jobs={jobs} runs={runs} now={now} selectedKey={null} onSelect={(j) => pushRoute(cronRoute({ at: 'job', profile: j.profile, id: j.id }))} onToggle={(j) => void toggle(j)} />
      </Tab>
      {isNew && (
        <CronDialog
          projectId={project.id}
          onClose={closeNew}
          onSaved={() => {
            again()
            void refreshProjects()
          }}
        />
      )}
    </>
  )
}

/** Only shown: an app has no address that the phone could open. */
function Apps({ items, failed, reload }: TabProps) {
  const { t, i18n } = useT()
  const nameOf = useBotNames()
  return (
    <Tab source="apps" items={items} failed={failed} reload={reload} empty={t('projects.empty.apps')}>
      <ul className="m-cardlist">
        {items?.apps.map((a) => (
          <li key={a.slug} className="m-pj-app">
            <AppWindow size={20} strokeWidth={1.75} aria-hidden="true" />
            <span className="m-conv-row-text">
              <span className="m-conv-row-title">{a.title}</span>
              <span className="m-conv-row-sub">{`${nameOf(a.profile)}, ${whenLabel(a.updatedAt, t, i18n.language as Lang)}`}</span>
              <span className="m-conv-row-sub m-pj-where">{t('projects.phone.appOnComputer')}</span>
            </span>
          </li>
        ))}
      </ul>
    </Tab>
  )
}
