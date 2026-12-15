import { Check, ChevronDown, Folder, Plus } from 'lucide-react'
import { useT } from '../../i18n/I18nProvider'
import { openProjectDialog } from '../../projects/ProjectDialog'
import { ProjectMark } from '../../projects/ProjectMark'
import { useProjects } from '../../projects/useProjects'
import { useSheets, type SheetView } from '../Sheet'

interface Props {
  value: string | null
  onChange: (id: string | null) => void
}

/** The project of a new conversation, picked in a sheet of its own. Archived ones cannot be picked. Nothing while the feature is off. */
export function ProjectPick({ value, isLoading = false, onChange }: Props & { /** A project is named, but the projects are not known yet. */ isLoading?: boolean }) {
  const { t } = useT()
  const { openView } = useSheets()
  const { enabled, byId } = useProjects()
  if (!enabled && !isLoading) return null
  const picked = byId(value)
  const name = isLoading ? t('common.loading') : (picked?.name ?? t('projects.none'))
  return (
    <button
      type="button"
      className="m-pick-btn"
      disabled={isLoading}
      aria-busy={isLoading || undefined}
      aria-label={`${t('projects.pick')}: ${name}`}
      onClick={() => openView(t('projects.pick'), (view) => <PickList value={picked?.id ?? null} onChange={onChange} view={view} />)}
    >
      {picked ? <ProjectMark project={picked} size={18} /> : <Folder size={16} strokeWidth={1.8} aria-hidden="true" />}
      <span className="m-pick-name">{name}</span>
      <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
    </button>
  )
}

function PickList({ value, onChange, view }: Props & { view: SheetView }) {
  const { t } = useT()
  const { projects } = useProjects()
  // The sheet goes first: what is picked may change the address under it.
  const pick = (id: string | null): void => void view.close(() => onChange(id))
  const row = (id: string | null, name: string, mark?: (typeof projects)[number]) => (
    <button key={id ?? ''} type="button" role="radio" aria-checked={id === value} className="m-more-row" onClick={() => pick(id)}>
      {mark ? <ProjectMark project={mark} size={20} /> : <Folder size={20} strokeWidth={1.75} aria-hidden="true" />}
      <span className="m-more-label">{name}</span>
      {id === value && <Check size={18} strokeWidth={2} aria-hidden="true" />}
    </button>
  )
  return (
    <>
      <div className="m-more" role="radiogroup" aria-label={t('projects.pick')}>
        {row(null, t('projects.none'))}
        {projects.filter((p) => !p.archived).map((p) => row(p.id, p.name, p))}
      </div>
      <button
        type="button"
        className="m-btn m-wide"
        // A project made after the owner went elsewhere is not put where they no longer are.
        onClick={() => void view.close(() => openProjectDialog({ onSaved: (p, wasLeft) => !wasLeft && onChange(p.id) }))}
      >
        <Plus size={18} strokeWidth={2} aria-hidden="true" /> {t('projects.newEllipsis')}
      </button>
    </>
  )
}
