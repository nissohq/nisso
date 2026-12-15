import { Check, ChevronDown, Folder, Plus } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { useT } from '../i18n/I18nProvider'
import { openProjectDialog } from './ProjectDialog'
import { ProjectMark } from './ProjectMark'
import { useProjects } from './useProjects'
import './projects.css'

interface Props {
  value: string | null
  onChange: (id: string | null) => void
  /** Offers "No project". */
  allowNone?: boolean
  /** Offers to make a new project, which is then picked. */
  allowNew?: boolean
  /** As wide as the fields of a form. */
  isField?: boolean
}

const NONE = ''

/** The project of something that is being made or shown. Archived projects cannot be picked. Nothing while the feature is off. */
export function ProjectPicker({ value, onChange, allowNone, allowNew, isField }: Props) {
  const { t } = useT()
  const { enabled, projects, byId } = useProjects()
  if (!enabled) return null
  const picked = byId(value)
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className={isField ? 'pj-field' : 'pj-pill'} aria-label={`${t('projects.pick')}: ${picked?.name ?? t('projects.none')}`}>
        {picked ? <ProjectMark project={picked} size={isField ? 18 : 16} /> : <Folder size={14} strokeWidth={1.8} aria-hidden="true" />}
        <span className="pj-pill-name">{picked?.name ?? t('projects.none')}</span>
        <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className={isField ? 'pj-menu is-field' : 'pj-menu'} align="start" sideOffset={6} collisionPadding={8} aria-label={t('projects.pick')}>
          <Menu.RadioGroup value={picked?.id ?? NONE} onValueChange={(id) => onChange(id || null)}>
            {allowNone && (
              <Menu.RadioItem className="pj-menu-item" value={NONE}>
                <span className="pj-menu-name">{t('projects.none')}</span>
                <Menu.ItemIndicator>
                  <Check size={14} aria-hidden="true" />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            )}
            {projects.filter((p) => !p.archived).map((p) => (
              <Menu.RadioItem key={p.id} className="pj-menu-item" value={p.id}>
                <ProjectMark project={p} size={17} />
                <span className="pj-menu-name">{p.name}</span>
                <Menu.ItemIndicator>
                  <Check size={14} aria-hidden="true" />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
          {allowNew && (
            <Menu.Item className="pj-menu-item" onSelect={() => openProjectDialog({ onSaved: (p) => onChange(p.id) })}>
              <Plus size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="pj-menu-name">{t('projects.newEllipsis')}</span>
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
