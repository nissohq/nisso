import { MessageSquare } from 'lucide-react'
import type { TaskCard } from '../../shared/home'
import { useT } from '../i18n/I18nProvider'
import { ProjectTag } from '../projects/ProjectTag'
import { botColor } from '../ui/botColor'

export interface BoardCard extends TaskCard {
  /** Board slug (needed to open the task). */
  board: string
  /** Shown only in the all-boards view. */
  boardLabel?: string
  /** Board display name (the list view shows it on every row). */
  boardName?: string
  /** Its project; left out: not shown. */
  project?: string
}

function dotClass(status: string): string {
  if (status === 'running') return 'dot dot-working'
  if (status === 'blocked') return 'dot dot-stuck'
  return 'dot'
}

export type OpenCard = (board: string, taskId: string, mod: boolean) => void

interface CardProps {
  card: BoardCard
  selected?: boolean
  dragging?: boolean
  onOpen: OpenCard
  onDragStart?: (e: React.DragEvent) => void
  onDragEnd?: () => void
  /** Profile name to bot display name. */
  nameOf?: (profile: string) => string
}

export function Card({ card, selected, dragging, onOpen, onDragStart, onDragEnd, nameOf = (n) => n }: CardProps) {
  const { t } = useT()
  return (
    <button
      type="button"
      className={['kcard', selected && 'kcard-selected', dragging && 'kcard-dragging'].filter(Boolean).join(' ')}
      data-card-key={`${card.board}:${card.id}`}
      draggable={!!onDragStart}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      aria-pressed={selected ? true : undefined}
      onClick={(e) => onOpen(card.board, card.id, e.metaKey || e.ctrlKey)}
    >
      {card.project && <ProjectTag id={card.project} />}
      {card.boardLabel && <span className="kcard-board">{card.boardLabel}</span>}
      <span className="kcard-title">{card.title}</span>
      <span className="kcard-meta">
        {card.assignee && (
          <span className="kcard-who">
            <span className="kcard-ava" style={{ background: botColor(card.assignee) }} aria-hidden="true">
              {[...nameOf(card.assignee)][0]?.toUpperCase()}
              <span className={dotClass(card.status)} />
            </span>
            <span>{nameOf(card.assignee)}</span>
          </span>
        )}
        {card.comment_count > 0 && (
          <span className="kcard-comments" title={t('kanban.card.comments')}>
            <MessageSquare size={12} strokeWidth={1.6} aria-hidden="true" />
            <span>{card.comment_count}</span>
          </span>
        )}
      </span>
    </button>
  )
}
