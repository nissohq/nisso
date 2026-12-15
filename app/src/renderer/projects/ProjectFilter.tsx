import { Check, ChevronDown } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { useT } from '../i18n/I18nProvider'
import { ProjectMark } from './ProjectMark'
import { refreshProjects, useProjects, type Membership, type Projects } from './useProjects'
import './projects.css'

/** `all`: everything; null: what is in no project; else the id of one. */
export type ProjectChoice = 'all' | null | { id: string }

/** The choice as it holds now: everything while the feature is off, or when the chosen project was archived or is gone. */
export function choiceNow(choice: ProjectChoice, { enabled, byId }: Projects): ProjectChoice {
  if (!enabled) return 'all'
  if (!choice || choice === 'all') return choice
  const project = byId(choice.id)
  return project && !project.archived ? choice : 'all'
}

export function useProjectChoice(choice: ProjectChoice): (projectId: Membership) => boolean {
  const all = useProjects()
  const now = choiceNow(choice, all)
  if (now === 'all') return () => true
  const id = now?.id ?? null
  // One that is not in the list of projects counts as none, but not one of which it is not known.
  return (x) => x !== undefined && (all.byId(x)?.id ?? null) === id
}

/** Under "No project": of how many of these it is not known whether they have one. */
export function ProjectUnknown({ choice, of, onRetry }: { choice: ProjectChoice; of: readonly Membership[]; /** Reads the list itself again. */ onRetry?: () => void }) {
  const { t } = useT()
  const all = useProjects()
  const count = choiceNow(choice, all) === null ? of.filter((x) => x === undefined).length : 0
  if (!count) return null
  const retry = (): void => {
    void refreshProjects()
    onRetry?.()
  }
  return (
    <p className="pj-failed" role="alert">
      <span>{t('projects.filter.unknown', { count })}</span>
      <button type="button" className="btn-outline" onClick={retry}>{t('projects.sidebar.retry')}</button>
    </p>
  )
}

interface Props {
  value: ProjectChoice
  onChange: (v: ProjectChoice) => void
  /** What else the list can be narrowed to, and which of them it is now. */
  others?: { id: string; name: string }[]
  other?: string
  onOther?: (id: string) => void
}

/** Narrows a list to one project. Nothing while the feature is off. */
export function ProjectFilter({ value, onChange, others = [], other, onOther }: Props) {
  const { t } = useT()
  const all = useProjects()
  const { enabled, projects, byId } = all
  if (!enabled) return null
  const now = choiceNow(value, all)
  const otherNow = others.find((o) => o.id === other)
  const picked = !otherNow && now && now !== 'all' ? byId(now.id) : null
  const isNone = !otherNow && now === null
  const label = otherNow?.name ?? picked?.name ?? (isNone ? t('projects.none') : t('projects.all'))
  const item = (key: string, name: string, choice: ProjectChoice, isOn: boolean, project?: (typeof projects)[number]) => (
    <Menu.CheckboxItem key={key} role="menuitemradio" className="pj-menu-item" checked={isOn} onSelect={() => onChange(choice)}>
      {project && <ProjectMark project={project} size={17} />}
      <span className="pj-menu-name">{name}</span>
      <Menu.ItemIndicator>
        <Check size={14} aria-hidden="true" />
      </Menu.ItemIndicator>
    </Menu.CheckboxItem>
  )
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="pj-filter" aria-label={`${t('projects.pick')}: ${label}`}>
        {picked && <ProjectMark project={picked} size={16} />}
        <span className="pj-pill-name">{label}</span>
        <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="pj-menu" align="end" sideOffset={6} collisionPadding={8} aria-label={t('projects.pick')}>
          {item('all', t('projects.all'), 'all', !otherNow && !picked && !isNone)}
          {projects.filter((p) => !p.archived).map((p) => item(p.id, p.name, { id: p.id }, p.id === picked?.id, p))}
          {others.map((o) => (
            <Menu.CheckboxItem key={`other:${o.id}`} role="menuitemradio" className="pj-menu-item" checked={o.id === otherNow?.id} onSelect={() => onOther?.(o.id)}>
              <span className="pj-menu-name">{o.name}</span>
              <Menu.ItemIndicator>
                <Check size={14} aria-hidden="true" />
              </Menu.ItemIndicator>
            </Menu.CheckboxItem>
          ))}
          {item('none', t('projects.none'), null, isNone)}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
