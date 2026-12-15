import { Plus, X } from 'lucide-react'
import type { DragEvent } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { showBotToast } from '../bots/actions/toast'
import type { Project } from '../../shared/projects'
import { useT } from '../i18n/I18nProvider'
import type { RowMenuItem } from '../sessions/RowContextMenu'
import { errorText } from '../ui/errorText'
import { openProjectDialog } from './ProjectDialog'
import { ProjectMark } from './ProjectMark'
import { refreshProjects, useProjects } from './useProjects'

type Row = Pick<SessionListItem, 'id' | 'profile' | 'lineage'>

const keyOf = (s: Pick<Row, 'id' | 'profile'>): string => `${s.profile || 'default'}/${s.id}`

/** Puts a conversation into a project, or takes it out of every one (null). */
export async function moveConversation(key: string, projectId: string | null): Promise<void> {
  await window.nisso.projectLink({ kind: 'session', key }, projectId)
  void refreshProjects()
}

/** The part of a conversation's menu about its project; empty while the feature is off. */
export function useProjectMenu(onError: (e: unknown) => void): (s: Row) => RowMenuItem[] {
  const { t } = useT()
  const { enabled, projects, ofSession } = useProjects()
  return (s) => {
    if (!enabled) return []
    const current = ofSession(s.profile, s.id, s.lineage)
    const move = (id: string | null): void => void moveConversation(keyOf(s), id).catch(onError)
    // The row may be gone by the time the dialog is saved, and a message in it with it.
    const intoNew = (p: Project): void => void moveConversation(keyOf(s), p.id).catch((e) => showBotToast({ tone: 'bad', text: errorText(e) || t('manage.failed') }))
    const items: RowMenuItem[] = projects
      .filter((p) => !p.archived)
      .map((p) => ({
        id: `project:${p.id}`,
        label: p.name,
        mark: <ProjectMark project={p} size={17} />,
        checked: p.id === current,
        onSelect: () => p.id !== current && move(p.id)
      }))
    items.push({ id: 'project-new', label: t('projects.newEllipsis'), icon: Plus, onSelect: () => openProjectDialog({ onSaved: intoNew }) })
    if (current) items.push({ id: 'project-none', label: t('projects.menu.takeOut'), icon: X, onSelect: () => move(null) })
    items[0].section = t('projects.menu.into')
    return items
  }
}

const DRAGGED = 'application/x-nisso-session'

/** For the row of a conversation, which can then be dragged onto a project; nothing while the feature is off. */
export function useConversationDrag() {
  const { enabled } = useProjects()
  return (s: Pick<Row, 'id' | 'profile'>) =>
    enabled
      ? {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            e.dataTransfer.setData(DRAGGED, keyOf(s))
            e.dataTransfer.effectAllowed = 'move'
          }
        }
      : {}
}

export const isConversationDrag = (e: DragEvent): boolean => e.dataTransfer.types.includes(DRAGGED)

/** The key of the dropped conversation; '' for anything else. */
export const droppedConversation = (e: DragEvent): string => e.dataTransfer.getData(DRAGGED)
