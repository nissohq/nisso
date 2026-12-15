import { ChevronRight, Plus } from 'lucide-react'
import { useEffect } from 'react'
import type { ProjectView } from '../../../shared/projects'
import { useT } from '../../i18n/I18nProvider'
import { openProjectDialog } from '../../projects/ProjectDialog'
import { ProjectMark } from '../../projects/ProjectMark'
import { useProjectNote } from '../../projects/useProjectNote'
import { hasProject, refreshProjects, useProjects } from '../../projects/useProjects'
import { useNav } from '../../shell/Nav'
import { BackBar } from '../BackBar'
import { useResumeKey } from '../resume'
import { backTo, projectsRoute, replaceRoute } from '../routes'
import { useSheets } from '../Sheet'
import { ProjectScreen } from './ProjectScreen'

/** `#/more/projects` the list, `…/<id>` one project, `…/<id>/<part>` its conversations, documents and so on. */
export function ProjectsScreen({ path = [] }: { path?: string[] }) {
  const { loaded, enabled, isMissing, byId } = useProjects()
  const isOff = isMissing || (loaded && !enabled)
  // Not under an open sheet, which may hold something typed.
  const { depth } = useSheets()
  useEffect(() => {
    if (isOff && !depth) replaceRoute({ tab: 'more' })
  }, [isOff, depth])
  const [id, ...rest] = path
  const project = byId(id)
  useGoneProject(enabled && !project ? id : undefined)
  if (isOff) return null
  if (project) return <ProjectScreen project={project} path={rest} />
  return <List isWaiting={!loaded || id !== undefined} />
}

const RETRY_MS = 3000

/** One that was deleted leads to the list. One that is only not known here (yet) does not. */
function useGoneProject(id: string | undefined): void {
  const resumeKey = useResumeKey()
  // With a sheet open, going back would only close that.
  const { depth } = useSheets()
  useEffect(() => {
    if (id === undefined || depth) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = (): void =>
      void refreshProjects().then((isNow) => {
        if (!live || hasProject(id)) return
        if (isNow) backTo(projectsRoute())
        else timer = setTimeout(ask, RETRY_MS)
      })
    ask()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [id, depth, resumeKey])
}

function List({ isWaiting }: { isWaiting: boolean }) {
  const { t } = useT()
  const nav = useNav()
  const { projects } = useProjects()
  const active = projects.filter((p) => !p.archived)
  const archived = projects.filter((p) => p.archived)
  const add = () => openProjectDialog({ onSaved: (p, wasLeft) => !wasLeft && nav.openProject?.(p.id) })
  return (
    <>
      <BackBar label={t('mobile.tabs.tools')} isNamed onBack={() => backTo({ tab: 'more' })}>
        {!isWaiting && (
          <button type="button" className="m-bar-btn" aria-label={t('projects.new')} onClick={add}>
            <Plus size={22} strokeWidth={1.9} aria-hidden="true" />
          </button>
        )}
      </BackBar>
      <h1 className="m-title">{t('projects.title')}</h1>
      {isWaiting ? (
        <p className="m-muted">{t('common.loading')}</p>
      ) : (
        <>
          {active.length > 0 ? (
            <Rows projects={active} />
          ) : (
            <>
              <p className="m-muted">{t('projects.list.none')}</p>
              <button type="button" className="m-btn m-wide" onClick={add}>{t('projects.new')}</button>
            </>
          )}
          {archived.length > 0 && (
            <section aria-labelledby="m-pj-archived">
              <h2 className="m-group" id="m-pj-archived">{t('projects.list.archived')}</h2>
              <Rows projects={archived} />
            </section>
          )}
        </>
      )}
    </>
  )
}

function Rows({ projects }: { projects: ProjectView[] }) {
  return (
    <ul className="m-cardlist">
      {projects.map((p) => (
        <li key={p.id}>
          <Row project={p} />
        </li>
      ))}
    </ul>
  )
}

function Row({ project }: { project: ProjectView }) {
  const nav = useNav()
  const { text } = useProjectNote(project)
  return (
    <button type="button" className="m-conv-row" onClick={() => nav.openProject?.(project.id)}>
      <ProjectMark project={project} size={32} />
      <span className="m-conv-row-text">
        <span className="m-conv-row-title">{project.name}</span>
        <span className="m-conv-row-sub">{text}</span>
      </span>
      <ChevronRight className="m-pj-go" size={18} aria-hidden="true" />
    </button>
  )
}
