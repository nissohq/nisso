import type { TFunction } from 'i18next'
import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { Card, type BoardCard, type OpenCard } from './Card'

export const COLUMN_ORDER = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done'] as const
const HIDE_WHEN_EMPTY = new Set(['triage', 'scheduled'])

const COLUMN_LABEL_KEYS: Record<string, string> = {
  triage: 'kanban.column.triage',
  todo: 'kanban.column.todo',
  scheduled: 'kanban.column.scheduled',
  ready: 'kanban.column.ready',
  running: 'kanban.column.running',
  blocked: 'kanban.column.blocked',
  review: 'kanban.column.review',
  done: 'kanban.column.done'
}

/** Translated column header; unknown columns keep their raw name. */
export function columnLabel(name: string, t: TFunction): string {
  return Object.hasOwn(COLUMN_LABEL_KEYS, name) ? t(COLUMN_LABEL_KEYS[name]) : name
}

export interface BoardColumn {
  name: string
  tasks: BoardCard[]
}

/** Puts columns into the fixed order, hides empty triage/scheduled, keeps unknown non-empty columns last. */
export function orderColumns(columns: BoardColumn[], hideWhenEmpty: ReadonlySet<string> = HIDE_WHEN_EMPTY): BoardColumn[] {
  const byName = new Map(columns.map((c) => [c.name, c]))
  const known = COLUMN_ORDER.map((name) => byName.get(name) ?? { name, tasks: [] }).filter(
    (c) => c.tasks.length > 0 || !hideWhenEmpty.has(c.name)
  )
  const extra = columns.filter((c) => !(COLUMN_ORDER as readonly string[]).includes(c.name) && c.tasks.length > 0)
  return [...known, ...extra]
}

/** The running column is set by the engine dispatcher: nothing can be dropped there. */
export const DROP_REFUSED = 'running'

interface BoardProps {
  columns: BoardColumn[]
  selectedKey?: string | null
  onOpen: OpenCard
  /** Drag & drop: the card was dropped on another (accepting) column. */
  onMove?: (card: BoardCard, to: string) => void
  /** Profile name to bot display name. */
  nameOf?: (profile: string) => string
  /** The columns that are only there when they have a card; left out: those of the task page. */
  hideWhenEmpty?: ReadonlySet<string>
}

const keyOf = (c: BoardCard) => `${c.board}:${c.id}`

export function Board({ columns, selectedKey, onOpen, onMove, nameOf, hideWhenEmpty }: BoardProps) {
  const { t } = useT()
  const [dragState, setDragState] = useState<{ card: BoardCard; from: string } | null>(null)
  const drag = dragState?.card ?? null
  const [over, setOver] = useState<string | null>(null)
  const accepts = (col: string) => !!drag && col !== DROP_REFUSED && col !== dragState?.from && (COLUMN_ORDER as readonly string[]).includes(col)
  const end = () => {
    setDragState(null)
    setOver(null)
  }
  return (
    <div className="kanban-scroll">
      <div className="kanban-cols">
        {orderColumns(columns, hideWhenEmpty).map((c) => (
          <section
            key={c.name}
            className={['kanban-col', drag && over === c.name && accepts(c.name) && 'kanban-col-over', drag && c.name === DROP_REFUSED && 'kanban-col-refuse'].filter(Boolean).join(' ')}
            data-column={c.name}
            onDragOver={(e) => {
              if (!accepts(c.name)) return
              e.preventDefault()
              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
              if (over !== c.name) setOver(c.name)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null) && over === c.name) setOver(null)
            }}
            onDrop={(e) => {
              if (!drag || !accepts(c.name)) return
              e.preventDefault()
              const card = drag
              end()
              onMove?.(card, c.name)
            }}
          >
            <h3 className="kanban-col-head">
              <span className={`kanban-col-dot kanban-col-dot-${c.name}`} aria-hidden="true" />
              <span className="kanban-col-name">{columnLabel(c.name, t)}</span>
              <span className="kanban-count">{c.tasks.length}</span>
            </h3>
            <div className="kanban-cards">
              {c.tasks.map((task) => (
                <Card
                  key={keyOf(task)}
                  card={task}
                  nameOf={nameOf}
                  selected={selectedKey === keyOf(task)}
                  dragging={!!drag && keyOf(drag) === keyOf(task)}
                  onOpen={onOpen}
                  onDragStart={
                    onMove
                      ? (e) => {
                          e.dataTransfer?.setData('text/plain', keyOf(task))
                          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
                          setDragState({ card: task, from: c.name })
                        }
                      : undefined
                  }
                  onDragEnd={end}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}
