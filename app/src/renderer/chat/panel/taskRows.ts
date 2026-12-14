import type { SessionTask, TaskDetail } from '../../../shared/home'
import { relativeTime } from '../../ui/relativeTime'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { clockOf, shortDate } from '../../cron/dateLabels'

export type TaskState = 'review' | 'blocked' | 'running' | 'todo' | 'done'

/** Groups of the Tasks tab, in the order of the approved plan (what needs the user first). */
export const TASK_STATES: { key: TaskState; labelKey: string }[] = [
  { key: 'review', labelKey: 'kanban.column.review' },
  { key: 'blocked', labelKey: 'kanban.column.blocked' },
  { key: 'running', labelKey: 'kanban.column.running' },
  { key: 'todo', labelKey: 'kanban.column.todo' },
  { key: 'done', labelKey: 'kanban.column.done' }
]

/** Kanban status -> panel group. Unknown statuses count as "To do". */
export function stateOf(status: string): TaskState {
  switch (status) {
    case 'running':
    case 'in_progress':
      return 'running'
    case 'review':
      return 'review'
    case 'blocked':
      return 'blocked'
    case 'done':
    case 'completed':
    case 'archived':
      return 'done'
    default:
      return 'todo'
  }
}

/** The state glyph at the start of a row (the mockup's text marks). */
export const STATE_MARK: Record<TaskState, string> = { review: '▲', blocked: '●', running: '◉', todo: '○', done: '✓' }

/** What the row adds from the task sheet: when it happened, and why it is stuck. */
export interface TaskExtra {
  when: string | null
  reason: string | null
}

function blockReason(d: TaskDetail): string | null {
  const evs = Array.isArray(d.events) ? d.events : []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]
    if (e?.kind !== 'blocked' && e?.kind !== 'block_loop_detected') continue
    const r = (e.payload as { reason?: unknown } | null | undefined)?.reason
    if (typeof r === 'string' && r && r !== 'initial_status') return r
  }
  return d.task.last_failure_error || null
}

const clock = (ts: number, now: Date): string => {
  const d = new Date(ts * 1000)
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString()
  if (same(d, now)) return tr('bots.day.today', { time: clockOf(ts * 1000, liveLang()) })
  const y = new Date(now)
  y.setDate(y.getDate() - 1)
  return same(d, y) ? tr('common.time.yesterday') : shortDate(ts * 1000, liveLang())
}

/** "done 10 minutes ago" / "running for 5 minutes" / "stopped since yesterday" / "today 10:18" from a task sheet. */
export function extraOf(d: TaskDetail, now: Date = new Date()): TaskExtra {
  const t = d.task
  const state = stateOf(t.status)
  const ago = (ts?: number | null) => (ts ? relativeTime(ts, now.getTime()) : null)
  let when: string | null = null
  if (state === 'review') when = ago(t.completed_at ?? t.started_at) && tr('chat.task.doneAgo', { when: ago(t.completed_at ?? t.started_at) })
  else if (state === 'running') when = ago(t.started_at) && tr('chat.task.runningAgo', { when: ago(t.started_at) })
  else if (state === 'blocked') when = ago(t.started_at ?? t.created_at) && tr('chat.task.stuckSince', { when: ago(t.started_at ?? t.created_at) })
  else if (state === 'done') when = t.completed_at ? clock(t.completed_at, now) : null
  return { when, reason: state === 'blocked' ? blockReason(d) : null }
}

/** "Basil · P2 · done 10 minutes ago" */
export function metaOf(t: SessionTask, extra?: TaskExtra): string {
  return [t.assignee ?? tr('chat.task.noOwner'), t.priority != null && t.priority > 0 ? `P${t.priority}` : null, extra?.when].filter(Boolean).join(' · ')
}

/** The second, coloured line of a row: what the user has to do, or why it is stuck. */
export function needOf(t: SessionTask, extra?: TaskExtra): { text: string; tone: 'warn' | 'bad' } | null {
  const s = stateOf(t.status)
  if (s === 'review') return { text: tr('chat.task.review'), tone: 'warn' }
  if (s === 'blocked') return { text: extra?.reason ? tr('bots.row.stuckOn', { task: extra.reason }) : tr('kanban.column.blocked'), tone: 'bad' }
  return null
}
