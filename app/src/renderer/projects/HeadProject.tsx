import { ArrowUpRight, Check, ChevronDown, Folder } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { Fragment } from 'react'
import { SHARE_PROFILE } from '../../shared/sharing'
import { showBotToast } from '../bots/actions/toast'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import type { RowMenuItem } from '../sessions/RowContextMenu'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { useProjectMenu } from './conversationProject'
import { ProjectMark } from './ProjectMark'
import { useProjects } from './useProjects'
import './projects.css'

/**
 * The project of an open conversation, in the line under its title after the bot's name: "· mark name ▾", or only a
 * folder while it has none. All of it opens the menu: open the project, move the conversation. Nothing while the feature
 * is off, nor for a guest's bot.
 */
export function HeadProject({ profile, id }: { profile: string; id: string }) {
  const { t } = useT()
  const nav = useNav()
  const { enabled, byId, ofSession } = useProjects()
  const menu = useProjectMenu((e) => showBotToast({ tone: 'bad', text: errorText(e) || t('manage.failed') }))
  // A guest's bot has no projects.
  if (!enabled || SHARE_PROFILE.test(profile)) return null
  const project = byId(ofSession(profile, id))
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className={project ? 'pj-in' : 'pj-in is-empty'} aria-label={project ? `${t('projects.pick')}: ${project.name}` : t('projects.chat.put')}>
        <span className="pj-in-sep" aria-hidden="true">·</span>
        {project ? (
          <>
            <ProjectMark project={project} size={16} />
            <span className="pj-in-name">{project.name}</span>
            <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
          </>
        ) : (
          <Folder size={14} strokeWidth={1.8} aria-hidden="true" />
        )}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="pj-menu" align="start" sideOffset={6} collisionPadding={8} aria-label={t('projects.pick')}>
          {project && nav.openProject && (
            <>
              <Menu.Item className="pj-menu-item" onSelect={() => nav.openProject?.(project.id)}>
                <ArrowUpRight size={15} strokeWidth={1.8} aria-hidden="true" />
                <span className="pj-menu-name">{t('projects.chat.open')}</span>
              </Menu.Item>
              <Menu.Separator className="pj-menu-sep" />
            </>
          )}
          <ProjectMenuItems items={menu({ id, profile })} />
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

/** The items of a conversation's project menu (`useProjectMenu`), inside a menu's content. */
export function ProjectMenuItems({ items }: { items: RowMenuItem[] }) {
  return items.map((m) => (
    <Fragment key={m.id}>
      {m.section && <Menu.Label className="pj-menu-label">{m.section}</Menu.Label>}
      <Menu.Item className="pj-menu-item" onSelect={m.onSelect}>
        {m.mark ?? (m.icon && <m.icon size={15} strokeWidth={1.8} aria-hidden="true" />)}
        <span className="pj-menu-name">{m.label}</span>
        {m.checked && <Check size={14} aria-hidden="true" />}
      </Menu.Item>
    </Fragment>
  ))
}

/** Above the messages: what the bot has of the conversation's project. An archived one is not given to it, nor any by an engine that cannot. */
export function ProjectKnown({ profile, id }: { profile: string; id: string }) {
  const { t } = useT()
  const nameOf = useBotNames()
  const { enabled, projectContext, byId, ofSession } = useProjects()
  const project = enabled && projectContext && !SHARE_PROFILE.test(profile) ? byId(ofSession(profile, id)) : null
  if (!project || project.archived) return null
  return (
    <p className="pj-known">
      <ProjectMark project={project} size={15} />
      <span>{t('projects.chat.knows', { bot: nameOf(profile) })}</span>
    </p>
  )
}
