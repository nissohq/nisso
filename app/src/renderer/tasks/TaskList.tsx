import { useState } from 'react'
import type { BoardCard, OpenCard } from '../kanban/Card'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { ProjectTag } from '../projects/ProjectTag'
import { botColor } from '../ui/botColor'
import { groupForList, LIST_TABS, needOf, tabCounts, taskMeta, type ListTab } from './taskMeta'
import './tasks.css'

const MARKS: Record<string, string> = { review: '▲', blocked: '●', running: '◉', ready: '●', done: '✓' }

interface Props {
  cards: BoardCard[]
  selectedKey?: string | null
  onOpen: OpenCard
  /** Profile name to bot display name. */
  nameOf?: (profile: string) => string
}

const keyOf = (c: BoardCard) => `${c.board}:${c.id}`

/** The list view of the task page: active / needs you / done tabs, groups by status, one row per task. */
export function TaskList({ cards, selectedKey, onOpen, nameOf = (n) => n }: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [tab, setTab] = useState<ListTab>('active')
  const counts = tabCounts(cards)
  const groups = groupForList(cards, tab, t)
  const nowMs = Date.now()
  return (
    <div className="tk-list-view">
      <div className="tk-tabs" role="tablist" aria-label={t('tasks.list.filter')}>
        {LIST_TABS.map((lt) => (
          <button key={lt.id} type="button" role="tab" aria-selected={tab === lt.id} onClick={() => setTab(lt.id)}>
            {t(lt.labelKey)} <span className="tk-tab-n">{counts[lt.id]}</span>
          </button>
        ))}
      </div>
      <div className="tk-groups">
        {groups.length === 0 && <p className="tk-empty">{t('tasks.list.empty')}</p>}
        {groups.map((g) => (
          <section key={g.status} className="tk-group" aria-label={g.label}>
            <div className="tk-ghead">
              {g.label} <span className="tk-ghead-n">· {g.items.length}</span>
            </div>
            <div className="tk-card">
              {g.items.map((c) => {
                const need = needOf(c, t)
                return (
                  <button
                    key={keyOf(c)}
                    type="button"
                    className={['tk-row', selectedKey === keyOf(c) && 'sel'].filter(Boolean).join(' ')}
                    data-card-key={keyOf(c)}
                    aria-pressed={selectedKey === keyOf(c) ? true : undefined}
                    onClick={(e) => onOpen(c.board, c.id, e.metaKey || e.ctrlKey)}
                  >
                    <span className={`tk-mark tk-mark-${c.status}`} aria-hidden="true">
                      {MARKS[c.status] ?? '○'}
                    </span>
                    <span className="tk-body">
                      <span className="tk-line">
                        <span className="tk-title">{c.title}</span>
                      </span>
                      <span className="tk-meta">{taskMeta(c, nowMs, t, lang, nameOf)}</span>
                      {need && (
                        <span className={`tk-need tk-need-${need.tone}`}>
                          {need.text}
                          <span className="tk-fix">{need.fix}</span>
                        </span>
                      )}
                    </span>
                    {c.project && <ProjectTag id={c.project} />}
                    {c.assignee && (
                      <span className="tk-ava" style={{ background: botColor(c.assignee) }} title={nameOf(c.assignee)} aria-hidden="true">
                        {[...nameOf(c.assignee)][0]?.toUpperCase()}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}
