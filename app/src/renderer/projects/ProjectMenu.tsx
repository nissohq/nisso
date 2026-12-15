import { Archive, ArchiveRestore, Ellipsis, Pencil, Trash2 } from 'lucide-react'
import { AlertDialog, DropdownMenu as Menu } from 'radix-ui'
import { useState } from 'react'
import type { Project } from '../../shared/projects'
import { showBotToast } from '../bots/actions/toast'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { openProjectDialog } from './ProjectDialog'
import { refreshProjects } from './useProjects'
import './projects.css'

/** Does something to a project; a failure is told, as its menu or button may be gone by then. */
export async function changeProject(run: () => Promise<unknown>, failed: string): Promise<void> {
  try {
    await run()
  } catch (e) {
    showBotToast({ tone: 'bad', text: errorText(e) || failed })
  }
  await refreshProjects()
}

export const setArchived = (p: Project, archived: boolean, failed: string): Promise<void> => changeProject(() => window.nisso.projectUpdate(p.id, { archived }), failed)

/** The menu of a project (its page, its card): edit, archive or restore, delete. */
export function ProjectMenu({ project }: { project: Project }) {
  const { t } = useT()
  const [isAsking, setAsking] = useState(false)
  const failed = t('manage.failed')
  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger className="pj-more" aria-label={t('projects.menu.more')}>
          <Ellipsis size={16} strokeWidth={1.8} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="pj-menu" align="end" sideOffset={4} collisionPadding={8} aria-label={t('projects.menu.more')}>
            <Menu.Item className="pj-menu-item" onSelect={() => openProjectDialog({ project })}>
              <Pencil size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="pj-menu-name">{t('projects.menu.edit')}</span>
            </Menu.Item>
            <Menu.Item className="pj-menu-item" onSelect={() => void setArchived(project, !project.archived, failed)}>
              {project.archived ? <ArchiveRestore size={15} strokeWidth={1.8} aria-hidden="true" /> : <Archive size={15} strokeWidth={1.8} aria-hidden="true" />}
              <span className="pj-menu-name">{project.archived ? t('projects.menu.restore') : t('projects.menu.archive')}</span>
            </Menu.Item>
            <Menu.Item className="pj-menu-item is-bad" onSelect={() => setAsking(true)}>
              <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="pj-menu-name">{t('common.delete')}</span>
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      <AlertDialog.Root open={isAsking} onOpenChange={setAsking}>
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="pd-backdrop" />
          <AlertDialog.Content className="pd pj-ask">
            <AlertDialog.Title className="pd-title">{t('projects.delete.title', { name: project.name })}</AlertDialog.Title>
            <AlertDialog.Description className="pj-ask-text">{t('projects.delete.text')}</AlertDialog.Description>
            <div className="pj-ask-foot">
              <AlertDialog.Cancel className="pd-btn">{t('common.cancel')}</AlertDialog.Cancel>
              <AlertDialog.Action className="pd-btn pj-ask-yes" onClick={() => void changeProject(() => window.nisso.projectRemove(project.id), failed)}>
                {t('common.delete')}
              </AlertDialog.Action>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </>
  )
}
