import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ProjectView } from '../../shared/projects'
import { BotAvatar } from '../bots/BotAvatar'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { LeftDialog, leftText } from './LeftDialog'
import { openProjectDialog } from './ProjectDialog'
import { ProjectMark } from './ProjectMark'
import { ProjectMenu } from './ProjectMenu'
import { useProjectNote } from './useProjectNote'
import { useProjects, type Projects } from './useProjects'
import '../cron/cronSchedule.css'
import './projects.css'

/** With the feature off there is no such page: a remembered address leads home. */
export function useProjectsPage(): Projects {
  const { navigate } = useNav()
  const p = useProjects()
  const isOff = p.loaded && !p.enabled
  useEffect(() => {
    if (isOff) navigate('home')
  }, [isOff, navigate])
  return p
}

/** All the projects. */
export function ProjectsPage() {
  const { t } = useT()
  const nav = useNav()
  const { enabled, projects, left } = useProjectsPage()
  const [isArchive, setArchive] = useState(false)
  const [isSorting, setSorting] = useState(false)
  // What is left out later does not open the dialog by itself.
  const isSorted = left.length === 0
  useEffect(() => {
    if (isSorted) setSorting(false)
  }, [isSorted])
  if (!enabled) return null
  const shown = projects.filter((p) => p.archived === isArchive)
  return (
    <div className="pj-page pj-list">
      <header className="pj-list-head">
        <h1>{t('projects.title')}</h1>
        <div className="cs-seg" role="group" aria-label={t('projects.list.which')}>
          <button type="button" aria-pressed={!isArchive} onClick={() => setArchive(false)}>{t('projects.list.active')}</button>
          <button type="button" aria-pressed={isArchive} onClick={() => setArchive(true)}>{t('projects.list.archived')}</button>
        </div>
        <button type="button" className="btn pj-new" onClick={() => openProjectDialog({ onSaved: (p) => nav.openProject?.(p.id) })}>
          <Plus size={14} strokeWidth={2} aria-hidden="true" />
          {t('projects.new')}
        </button>
      </header>
      <div className="pj-list-body">
        {shown.length === 0 && <p className="pj-empty">{isArchive ? t('projects.list.noArchived') : t('projects.list.none')}</p>}
        {shown.length > 0 && (
          <div className="pj-cards">
            {shown.map((p) => (
              <ProjectCard key={p.id} project={p} />
            ))}
          </div>
        )}
        {left.length > 0 && !isArchive && (
          <p className="pj-left">
            <span>{t('projects.left.line', { what: leftText(left, t) })}</span>
            <button type="button" className="btn-outline" onClick={() => setSorting(true)}>{t('projects.left.sort')}</button>
          </p>
        )}
      </div>
      {isSorting && left.length > 0 && <LeftDialog items={left} onClose={() => setSorting(false)} />}
    </div>
  )
}

function ProjectCard({ project }: { project: ProjectView }) {
  const nav = useNav()
  return (
    <article className="pj-card pj-tile" aria-label={project.name}>
      <div className="pj-tile-head">
        <ProjectMark project={project} size={28} />
        <h2>
          <button type="button" className="pj-tile-open" onClick={() => nav.openProject?.(project.id)}>{project.name}</button>
        </h2>
        <ProjectMenu project={project} />
      </div>
      <p className="pj-tile-text">{project.description}</p>
      <p className="pj-tile-foot">
        <Foot project={project} />
      </p>
    </article>
  )
}

function Foot({ project }: { project: ProjectView }) {
  const nameOf = useBotNames()
  const { text, when, bot } = useProjectNote(project)
  return (
    <>
      {bot && <BotAvatar profile={bot} label={nameOf(bot)} size={18} />}
      {when ? `${text}, ${when}` : text}
    </>
  )
}
