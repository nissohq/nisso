import type { Lang } from '../../shared/i18n'
import type { ProjectView } from '../../shared/projects'
import { whenLabel } from '../docs/format'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useUnread } from '../sessions/unread'
import { useProjects } from './useProjects'

const DAY_MS = 86_400_000

export interface ProjectNote {
  text: string
  /** When it was last alive, where the text does not say it. */
  when?: string
  /** The bot that the text is about. */
  bot?: string
}

/** What a project needs from the owner; else who suggested it, else when it was last alive. */
export function useProjectNote({ id, waiting, createdBy, lastActivity }: ProjectView): ProjectNote {
  const { t, i18n } = useT()
  const nameOf = useBotNames()
  const unread = useUnread()
  const replies = useProjects().countSessions(id, unread.ids)
  const when = lastActivity ? whenLabel(lastActivity, t, i18n.language as Lang) : ''
  if (waiting > 0) return { text: t('projects.list.waiting', { count: waiting }), when }
  if (replies > 0) return { text: t('projects.list.replies', { count: replies }), when }
  if (createdBy) return { text: t('projects.list.suggestedBy', { name: nameOf(createdBy) }), bot: createdBy }
  if (!lastActivity) return { text: t('projects.list.nothing') }
  const days = Math.floor((Date.now() - lastActivity) / DAY_MS)
  return { text: days >= 1 ? t('projects.list.quiet', { count: days }) : t('projects.list.last', { when }) }
}
