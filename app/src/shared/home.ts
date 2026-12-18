/** A bot as the pickers and name lookups need it (no kanban state). */
export type BotName = Pick<BotStatus, 'name' | 'displayName'>

export interface BotStatus {
  name: string
  displayName: string
  state: 'working' | 'stuck' | 'idle'
  task?: string
  /** unix seconds */
  lastActive?: number
}

export interface SessionRow {
  id: string
  title: string | null
  preview: string | null
  /** unix seconds */
  lastActive: number
  source: string
}

export interface TaskComment {
  id: number
  task_id: string
  author: string
  body: string
  created_at: number
}

export interface TaskAttachment {
  id: number
  task_id: string
  filename: string
  content_type: string
  size: number
}

export interface TaskRun {
  id: number
  task_id?: string
  profile?: string | null
  status?: string
  started_at?: number | null
  ended_at?: number | null
  outcome?: string | null
  summary?: string | null
  error?: string | null
}

export interface TaskEvent {
  id: number
  task_id?: string
  kind: string
  payload?: unknown
  created_at?: number
  run_id?: number | null
}

export interface LinkedTask {
  id: string
  title?: string
  status?: string
  assignee?: string | null
}

/** The task object (API reference §2.1), documented fields only; all but the first three optional. */
export interface TaskInfo {
  id: string
  title: string
  status: string
  body?: string | null
  assignee?: string | null
  priority?: number | null
  result?: string | null
  latest_summary?: string | null
  created_by?: string | null
  created_at?: number
  started_at?: number | null
  completed_at?: number | null
  workspace_kind?: string | null
  workspace_path?: string | null
  branch_name?: string | null
  last_failure_error?: string | null
  consecutive_failures?: number
  block_kind?: string | null
  /** The attempt that runs now; absent on an older engine */
  current_run_id?: number | null
}

/** Editable fields of `PATCH /tasks/{id}`. `assignee: null` or `''` unassigns. */
export interface TaskPatch {
  status?: string
  title?: string
  body?: string
  assignee?: string | null
  priority?: number
}

/** `GET /tasks/{id}` (API reference §2.2). */
export interface TaskDetail {
  task: TaskInfo
  comments: TaskComment[]
  events?: TaskEvent[]
  attachments: TaskAttachment[]
  links?: { parents?: string[]; children?: string[] }
  link_tasks?: LinkedTask[]
  child_results?: unknown
  runs?: TaskRun[]
}

export interface BoardInfo {
  slug: string
  name: string
  total: number
}

export interface TaskCard {
  id: string
  title: string
  assignee: string | null
  status: string
  comment_count: number
  latest_summary: string | null
  /** unix seconds, when the board API reports them */
  created_at?: number | null
  started_at?: number | null
  completed_at?: number | null
}

export interface BoardView {
  columns: { name: string; tasks: TaskCard[] }[]
}

/** A kanban task created/assigned in one chat session (`session_id` on the board's task objects). */
export interface SessionTask {
  id: string
  board: string
  title: string
  assignee: string | null
  priority: number | null
  status: string
}

/**
 * A kanban task with an active distress signal (`GET /diagnostics`): a dead worker, repeated failures, a long
 * block, a deadlock… Only the most severe diagnostic is carried; `more` counts the others.
 */
export interface StuckTask {
  board: string
  id: string
  title: string
  assignee: string | null
  status: string
  /** Diagnostic kind, e.g. `stale_running`, `repeated_failures`, `stuck_in_blocked`. */
  kind: string
  severity: 'warning' | 'error' | 'critical'
  /** The server's (English) title and explanation. */
  title_en: string
  detail: string
  /** unix seconds the signal was last seen */
  at: number
  more: number
}
