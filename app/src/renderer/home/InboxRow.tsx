import { Clock, Reply, Check, UserPlus, Info } from 'lucide-react'
import { MachineTag } from '../machines/MachineTag'
import type { TFunction } from 'i18next'
import type { ReactNode, Ref } from 'react'
import type { InboxItem } from '../../shared/inbox'
import { onBehalfOf } from '../../shared/taskThread'
import { choicesOf, previewOf, reasonOf, senderOf, subjectOf } from '../../shared/inboxText'
import { BotAvatar } from '../bots/BotAvatar'
import { fullTime, messageTime } from '../ui/messageTime'
import { ProjectTag } from '../projects/ProjectTag'
import { useProjects } from '../projects/useProjects'
import { useT } from '../i18n/I18nProvider'
import { SnoozeMenu } from './SnoozeMenu'

/** Translation key of the label shown for each way an item was closed. */
export const CLOSED_LABEL_KEY = {
  answered: 'home.closed.answered',
  'no-answer': 'home.closed.noAnswer',
  expired: 'home.closed.expired',
  released: 'home.closed.released'
} as const

/** When the row's message arrived: a to-do counts from its first appearance, an info item from its latest update. */
export function rowTime(i: InboxItem, mode: RowMode, t: TFunction, nowMs: number = Date.now()): string {
  if (i.closed) return t(CLOSED_LABEL_KEY[i.closed.reason])
  return messageTime(mode === 'todo' || mode === 'snoozed' ? (i.firstAt ?? i.at) : i.at, nowMs)
}

export type RowMode = 'todo' | 'snoozed' | 'info' | 'done'

interface Props {
  item: InboxItem
  variant: 'list' | 'compact' | 'mobile'
  mode: RowMode
  selected?: boolean
  /** List only: the keyboard cursor (j/k) is on this row. */
  focused?: boolean
  nameOf: (name: string) => string
  /** Mobile only: a 40 px preview image on the right and a ref to observe for lazy loading. */
  thumb?: string | null
  liRef?: Ref<HTMLLIElement>
  /** Mobile only: buttons under the message. */
  footer?: ReactNode
  /** Cmd+click asks for a new pane column. */
  onOpen: (key: string, opts?: { newColumn: true }) => void
}

const isCron = (i: InboxItem): boolean => i.kind === 'cron' || !!i.jobId || i.who === 'cron'

export function ItemAvatar({ item, sender, size }: { item: InboxItem; sender: string; size: number }) {
  if (isCron(item))
    return (
      <span className="ir-av-sys" style={{ width: size, height: size }} aria-hidden="true">
        <Clock size={Math.round(size * 0.5)} strokeWidth={1.7} />
      </span>
    )
  // A guest is no bot: the engine is not asked for their picture.
  if (item.kind === 'guest-join')
    return (
      <span className="ir-av-sys" style={{ width: size, height: size }} aria-hidden="true">
        <UserPlus size={Math.round(size * 0.5)} strokeWidth={1.7} />
      </span>
    )
  // The app's own word to the owner: no bot says it.
  if (item.kind === 'notice')
    return (
      <span className="ir-av-sys" style={{ width: size, height: size }} aria-hidden="true">
        <Info size={Math.round(size * 0.5)} strokeWidth={1.7} />
      </span>
    )
  return <BotAvatar profile={item.who} label={item.guest?.bot ?? sender} size={size} />
}

/**
 * One inbox row, written like an incoming mail: who and when on top, what it is about, then one muted line of
 * the message (or the choices of a question). Bold while it waits on you; the reason sits quietly next to the name.
 */
export function InboxRow({ item, variant, mode, selected, focused, nameOf, thumb, liRef, footer, onOpen }: Props) {
  const { t } = useT()
  const { byId, ofItem } = useProjects()
  const project = variant === 'list' ? byId(ofItem(item)) : null
  const sender = senderOf(item, nameOf)
  const reason = reasonOf(item)
  const subject = subjectOf(item)
  const preview = previewOf(item)
  const choices = choicesOf(item)
  const behalf = onBehalfOf(item, nameOf)
  const todo = mode === 'todo'
  const unread = mode === 'todo' || mode === 'info'
  const time = rowTime(item, mode, t)
  const when = item.closed ? item.closed.at : mode === 'todo' || mode === 'snoozed' ? (item.firstAt ?? item.at) : item.at
  const open = (e: { metaKey: boolean }) => (e.metaKey ? onOpen(item.key, { newColumn: true }) : onOpen(item.key))

  if (variant === 'compact')
    return (
      <li className="ir ir-compact">
        <button type="button" className="ir-main" aria-current={selected ? 'true' : undefined} onClick={open}>
          {mode !== 'done' && <span className="ir-dot ir-dot-warn" aria-hidden="true" />}
          <ItemAvatar item={item} sender={sender} size={20} />
          <span className="ir-name">{sender}</span>
          <span className="ir-line">
            <span className={todo ? 'ir-reason ir-reason-todo' : 'ir-reason'}>{reason}</span>
            {subject && <span className="ir-muted"> · {subject}</span>}
          </span>
          <MachineTag item={item} />
          <span className="ir-time">{time}</span>
        </button>
      </li>
    )

  const cls = ['ir', variant === 'mobile' ? 'ir-mobile' : 'ir-list', unread ? 'ir-unread' : '', focused ? 'ir-focused' : ''].filter(Boolean).join(' ')
  return (
    <li className={cls} ref={liRef} data-key={item.key}>
      <button type="button" className="ir-main" aria-current={selected ? 'true' : undefined} onClick={open}>
        <span className={unread ? 'ir-dot' : 'ir-dot ir-dot-off'} aria-hidden="true" />
        <ItemAvatar item={item} sender={sender} size={variant === 'mobile' ? 36 : 32} />
        <span className="ir-body">
          <span className="ir-top">
            <span className="ir-name">{sender}</span>
            <span className="ir-reason">{reason}</span>
            {behalf && <span className="ir-behalf">· {behalf}</span>}
            {project && <ProjectTag id={project.id} />}
            <MachineTag item={item} />
            <time className="ir-time" title={fullTime(when)}>{time}</time>
          </span>
          <span className="ir-subject">
            <span className="ir-subject-text">{subject}</span>
            {item.reply && <span className="ir-tag">{t('home.row.newReply')}</span>}
          </span>
          {choices ? (
            <span className="ir-preview ir-choices">
              <Reply size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>{choices}</span>
            </span>
          ) : (
            preview && <span className="ir-preview">{preview}</span>
          )}
        </span>
        {thumb && <img className="m-card-thumb ir-thumb" src={thumb} alt="" />}
      </button>
      {footer}
      {variant === 'list' && (todo || mode === 'info') && (
        <div className="ir-acts">
          {todo && (
            <>
              <button type="button" className="ir-act" aria-label={t('home.row.reply')} title={t('home.row.reply')} onClick={() => onOpen(item.key)}>
                <Reply size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {!item.machine && <SnoozeMenu item={item} icon />}
            </>
          )}
          {mode === 'info' && (
            <button type="button" className="ir-act" aria-label={t('home.row.done')} title={t('home.row.doneHint')} onClick={() => void window.nisso.markRead(item.key).catch(() => {})}>
              <Check size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </li>
  )
}
