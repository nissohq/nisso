import { Plus } from 'lucide-react'
import { useEffect, useRef, type KeyboardEvent } from 'react'
import type { ProjectView } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { useNav } from '../shell/Nav'
import { PROJECT_TABS, type ProjectTab } from '../shell/routes'
import { ProjectMark } from './ProjectMark'
import { ProjectMenu, setArchived } from './ProjectMenu'
import { ProjectOverview } from './ProjectOverview'
import { AppsTab, DocsTab, JobsTab, SessionsTab, TasksTab, type TabProps } from './ProjectTabs'
import { useProjectsPage } from './ProjectsPage'
import { useProjectItems } from './useProjectItems'
import { hasProject, refreshProjects } from './useProjects'
import './projects.css'
import { useKanban } from '../hooks/useKanban'

const TAB_KEYS: Record<ProjectTab, string> = {
  overview: 'projects.tab.overview',
  sessions: 'projects.tab.sessions',
  docs: 'projects.tab.docs',
  tasks: 'projects.tab.tasks',
  jobs: 'projects.tab.jobs',
  apps: 'projects.tab.apps'
}
/** What the button of the tab makes. On the phone no document is made: there it is a conversation, too. */
const NEW_KEYS: Record<ProjectTab, string> = {
  overview: 'projects.make.session',
  sessions: 'projects.make.session',
  docs: 'projects.make.doc',
  tasks: 'projects.make.task',
  jobs: 'projects.make.job',
  apps: 'projects.make.session'
}
const VIEWS: Record<ProjectTab, (p: TabProps) => React.ReactNode> = { overview: ProjectOverview, sessions: SessionsTab, docs: DocsTab, tasks: TasksTab, jobs: JobsTab, apps: AppsTab }

/** A project's own page. One that was removed elsewhere leads to the list. */
export function ProjectPage() {
  const nav = useNav()
  const { enabled, byId } = useProjectsPage()
  const project = byId(nav.project)
  const { navigate, project: id } = nav
  const isMissing = enabled && !project
  useEffect(() => {
    if (!isMissing) return
    let live = true
    // One that was made just now may not be in the list yet.
    void refreshProjects().then(() => live && !hasProject(id ?? '') && navigate('projects'))
    return () => {
      live = false
    }
  }, [isMissing, id, navigate])
  return enabled && project ? <Page project={project} tab={nav.projectTab ?? 'overview'} /> : null
}

function Page({ project, tab }: { project: ProjectView; tab: ProjectTab }) {
  const { t } = useT()
  const nav = useNav()
  const { items, failed, reload } = useProjectItems(project)
  // A tab that makes something in its own place says here how.
  const make = useRef<(() => void) | null>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const kanban = useKanban()
  // A link may still lead to the tasks with the kanban off.
  const shown = PROJECT_TABS.filter((x) => kanban || x !== 'tasks' || x === tab)
  const open = (to: ProjectTab): void => nav.openProject?.(project.id, to)
  const onKeyDown = (e: KeyboardEvent): void => {
    const at = shown.indexOf(tab)
    const n = shown.length
    const to = { ArrowRight: (at + 1) % n, ArrowLeft: (at + n - 1) % n, Home: 0, End: n - 1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    open(shown[to])
    tabs.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus()
  }
  const newSession = (): void => nav.openSession('', undefined, undefined, undefined, { project: project.id })
  const View = VIEWS[tab]
  return (
    <div className="pj-page">
      <header className="pj-head">
        <div className="pj-head-row">
          <ProjectMark project={project} size={32} />
          <h1 className="pj-title">{project.name}</h1>
          {!project.archived && (
            <button type="button" className="btn pj-new" onClick={() => (make.current ?? newSession)()}>
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              {t(NEW_KEYS[tab === 'docs' && isMobile() ? 'overview' : tab])}
            </button>
          )}
          <ProjectMenu project={project} />
        </div>
        <div className="pj-tabs" role="tablist" aria-label={t('projects.tab.label')} ref={tabs} onKeyDown={onKeyDown}>
          {shown.map((x) => (
            <button key={x} type="button" role="tab" id={`pj-tab-${x}`} aria-controls="pj-panel" aria-selected={x === tab} tabIndex={x === tab ? 0 : -1} onClick={() => open(x)}>
              {t(TAB_KEYS[x])}
              {x !== 'overview' && <span className="pj-tab-n">{project.counts[x]}</span>}
            </button>
          ))}
        </div>
      </header>
      {project.archived && (
        <p className="pj-archived">
          {t('projects.archivedNote')}
          <button type="button" className="btn-outline" onClick={() => void setArchived(project, false, t('manage.failed'))}>
            {t('projects.menu.restore')}
          </button>
        </p>
      )}
      <div className={`pj-panel is-${tab}`} role="tabpanel" id="pj-panel" aria-labelledby={`pj-tab-${tab}`}>
        <View key={tab} project={project} items={items} failed={failed} reload={reload} make={make} />
      </div>
    </div>
  )
}
