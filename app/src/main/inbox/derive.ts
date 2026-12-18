import type { InboxItem } from '../../shared/inbox'
import { parseSignal } from '../../shared/signals'
import type { KanbanEvent } from './kanban-feed'

export interface Derived {
  upsert?: InboxItem
  resolveKey?: string
  /** A question that the bot which gave the task can answer: the owner gets it later, if at all. */
  hold?: true
}

/** The engine's mark on a worker's question that went to the bot that gave the task. */
export const isMarkedQuestion = (e: KanbanEvent): boolean => e.payload?.nisso_question === true

const RESOLVE = new Set(['claimed', 'unblocked', 'review_reopened', 'archived'])

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

export function deriveFromKanban(e: KanbanEvent, taskTitle: string, assignee: string | null): Derived | null {
  const key = `kanban:${e.board}:${e.task_id}`
  const p = e.payload ?? {}
  const item = (kind: InboxItem['kind'], summary?: string): Derived => ({
    upsert: {
      key, kind, title: taskTitle, who: assignee ?? 'default',
      board: e.board, taskId: e.task_id, summary, at: e.created_at, sourceEventId: e.id
    }
  })
  switch (e.kind) {
    case 'review_requested': return item('approval')
    case 'blocked':
    case 'block_loop_detected': {
      // A task created blocked (a gate) or waiting on another task/a transient error is not the user's to answer.
      const kind = str(p.kind)
      if (p.reason === 'initial_status' || kind === 'dependency' || kind === 'transient') return null
      const reason = str(p.reason)
      const d = item('blocked', reason)
      const signal = parseSignal(reason)
      if (signal && d.upsert) d.upsert.signal = signal
      if (d.upsert) d.upsert.blockKind = kind ?? 'needs_input'
      if (d.upsert && typeof e.run_id === 'number') d.upsert.attempt = e.run_id
      if (isMarkedQuestion(e) && d.upsert) {
        d.upsert.question = true
        // Not for `block_loop_detected`: the task is in triage, where no bot answers it.
        if (e.kind === 'blocked') d.hold = true
      }
      return d
    }
    case 'crashed':
    case 'gave_up':
    case 'timed_out': return item('failed', str(p.error))
    case 'completed': return item('done', str(p.summary))
    case 'status': {
      const s = p.status
      return s === 'review' || s === 'blocked' ? null : { resolveKey: key }
    }
    default:
      return RESOLVE.has(e.kind) ? { resolveKey: key } : null
  }
}
