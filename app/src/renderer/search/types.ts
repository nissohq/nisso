import type { Route } from '../shell/routes'

export type SearchKind = 'project' | 'page' | 'session' | 'bot' | 'cron' | 'task' | 'file'

export type SearchTarget =
  | { type: 'page'; route: Route }
  | { type: 'project'; id: string }
  | { type: 'session'; id: string; profile: string; lineage?: string[] }
  | { type: 'bot'; name: string }
  | { type: 'cron'; id: string }
  | { type: 'task'; board: string; id: string }
  | { type: 'file'; path: string }

export interface SearchItem {
  key: string
  kind: SearchKind
  title: string
  /** Right-aligned hint: page/bot name, board, folder… */
  hint?: string
  target: SearchTarget
}

export interface SearchGroup {
  id: SearchKind
  label: string
  items: SearchItem[]
}

/** Translation key of each result group's heading. */
export const GROUP_LABEL_KEYS: Record<SearchKind, string> = {
  project: 'search.group.project',
  page: 'search.group.page',
  session: 'search.group.session',
  bot: 'search.group.bot',
  cron: 'search.group.cron',
  task: 'search.group.task',
  file: 'search.group.file'
}
export const GROUP_ORDER: SearchKind[] = ['project', 'page', 'session', 'bot', 'cron', 'task', 'file']
export const PER_GROUP = 5
export const SESSION_DELAY_MS = 200
