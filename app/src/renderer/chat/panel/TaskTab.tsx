import { useEffect, useState } from 'react'
import type { SessionTask } from '../../../shared/home'
import { useBotNames } from '../../hooks/useBotNames'
import { useNav } from '../../shell/Nav'
import { botColor } from '../../ui/botColor'
import { extraOf, metaOf, needOf, STATE_MARK, stateOf, TASK_STATES, type TaskExtra } from './taskRows'
import { TASKS_ROUTE } from './openTask'
import { useT } from '../../i18n/I18nProvider'

/** Extra row info (when, block reason) from each task's sheet; refetched when the task or its status changes. */
function useTaskExtras(tasks: SessionTask[]): Record<string, TaskExtra> {
  const [extras, setExtras] = useState<Record<string, TaskExtra>>({})
  const sig = tasks.map((t) => `${t.board}/${t.id}:${t.status}`).join('|')
  useEffect(() => {
    let alive = true
    const api = window.nisso
    if (!api?.taskDetail) return
    for (const t of tasks) {
      void api
        .taskDetail(t.board, t.id)
        .then((d) => alive && setExtras((m) => ({ ...m, [`${t.board}/${t.id}`]: extraOf(d) })))
        .catch(() => {})
    }
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig])
  return extras
}

/** The Tasks tab: this conversation's tasks in status groups (the Tasks page's rows, small). */
export function TaskTab({ tasks, onOpen }: { tasks: SessionTask[]; onOpen: (t: SessionTask) => void }) {
  const { t: tr } = useT()
  const nav = useNav()
  const extras = useTaskExtras(tasks)
  const nameOf = useBotNames()
  return (
    <div className="ip-pane">
      <div className="ip-scroll ip-groups">
        {tasks.length === 0 && <p className="ip-empty">{tr('chat.task.empty')}</p>}
        {TASK_STATES.map((g) => {
          const items = tasks.filter((t) => stateOf(t.status) === g.key)
          if (items.length === 0) return null
          return (
            <section key={g.key} className="ip-group" aria-label={tr(g.labelKey)}>
              <h3 className="ip-group-head">
                {tr(g.labelKey)} <span>· {items.length}</span>
              </h3>
              <ul className="ip-card ip-list">
                {items.map((t) => {
                  const extra = extras[`${t.board}/${t.id}`]
                  const need = needOf(t, extra)
                  return (
                    <li key={`${t.board}/${t.id}`}>
                      <button type="button" className="ip-row ip-task" onClick={() => onOpen(t)}>
                        <span className={`ip-mark ip-mark-${g.key}`} aria-hidden>
                          {STATE_MARK[g.key]}
                        </span>
                        <span className="ip-main">
                          <span className="ip-task-title">{t.title}</span>
                          <span className="ip-meta">{metaOf({ ...t, assignee: t.assignee && nameOf(t.assignee) }, extra)}</span>
                          {need && <span className={`ip-need ip-need-${need.tone}`}>{need.text}</span>}
                        </span>
                        {t.assignee && (
                          <span className="ip-avatar" style={{ background: botColor(t.assignee) }} aria-hidden>
                            {[...nameOf(t.assignee)][0]?.toUpperCase()}
                          </span>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
      <footer className="ip-foot">
        <button type="button" className="ip-link" onClick={() => nav.navigate(TASKS_ROUTE)}>
          {tr('chat.task.openTasks')}
        </button>
      </footer>
    </div>
  )
}
