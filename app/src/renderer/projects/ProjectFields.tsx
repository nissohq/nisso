import { PROJECT_COLORS, PROJECT_LIMITS } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import { useProjects } from './useProjects'
import type { ProjectForm } from './useProjectForm'
import './projects.css'

const COLOR_KEYS = ['projects.color.blue', 'projects.color.red', 'projects.color.indigo', 'projects.color.green', 'projects.color.brown', 'projects.color.purple', 'projects.color.gray'] as const

/** What every project has, on the computer and on the phone: its name, color and description. */
export function ProjectFields({ form, autoFocus }: { form: ProjectForm; autoFocus?: boolean }) {
  const { t } = useT()
  const { projectContext } = useProjects()
  return (
    <>
      <label className="pd-field">
        <span className="pd-label">{t('projects.dialog.name')}</span>
        <input className="pd-input" autoFocus={autoFocus} value={form.name} maxLength={PROJECT_LIMITS.name} onChange={(e) => form.setName(e.target.value)} />
      </label>
      <div className="pd-field">
        <span className="pd-label" id="pd-color">{t('projects.dialog.color')}</span>
        <div className="pd-colors" role="radiogroup" aria-labelledby="pd-color">
          {PROJECT_COLORS.map((c, i) => (
            <label key={c} className="pd-color" style={{ background: c }}>
              <input type="radio" name="project-color" value={c} checked={c === form.color} aria-label={t(COLOR_KEYS[i])} onChange={() => form.setColor(c)} />
            </label>
          ))}
        </div>
      </div>
      <div className="pd-field">
        <label className="pd-label" htmlFor="pd-description">{t('projects.dialog.description')}</label>
        <textarea id="pd-description" className="pd-input pd-text" aria-describedby="pd-hint" value={form.description} maxLength={PROJECT_LIMITS.description} onChange={(e) => form.setDescription(e.target.value)} />
        <span className="pd-hint" id="pd-hint">{t(projectContext ? 'projects.dialog.descriptionHint' : 'projects.dialog.descriptionHintPlain')}</span>
      </div>
    </>
  )
}
