import { useT } from '../i18n/I18nProvider'
import { useProjects, type Membership } from './useProjects'
import './projects.css'

/** What project a row belongs to, or that it has none. Nothing while that is not known, or the feature is off. */
export function ProjectTag({ id }: { id: Membership }) {
  const { t } = useT()
  const { enabled, byId } = useProjects()
  if (!enabled || id === undefined) return null
  const project = byId(id)
  return (
    <span className="pj-tag">
      {project && <span className="pj-tag-dot" style={{ background: project.color }} aria-hidden="true" />}
      <span className="pj-tag-name">{project ? project.name : t('projects.none')}</span>
    </span>
  )
}
