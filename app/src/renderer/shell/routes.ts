import { translateLive } from '../../shared/i18n/errors'

export type Route = 'home' | 'inbox' | 'bots' | 'tasks' | 'kanban' | 'files' | 'cron' | 'apps' | 'settings' | 'sessions' | 'usage' | 'profile' | 'projects' | 'project'

export const PROJECT_TABS = ['overview', 'sessions', 'docs', 'tasks', 'jobs', 'apps'] as const
export type ProjectTab = (typeof PROJECT_TABS)[number]

/** Where a page about projects is: kept in the address, so that a reload comes back to it. */
export interface ProjectPlace {
  route: 'projects' | 'project'
  project?: string
  projectTab?: ProjectTab
}

/** '' for every other page: those are not in the address. */
export function projectHash(at: { route: Route; project?: string; projectTab?: ProjectTab }): string {
  if (at.route === 'projects') return '#/projects'
  if (at.route !== 'project' || !at.project) return ''
  return `#/project/${encodeURIComponent(at.project)}/${at.projectTab ?? 'overview'}`
}

export function parseProjectHash(hash: string): ProjectPlace | null {
  const [, page, id, tab] = hash.replace(/^#/, '').split('/')
  if (page === 'projects') return { route: 'projects' }
  if (page !== 'project' || !id) return null
  try {
    return { route: 'project', project: decodeURIComponent(id), projectTab: PROJECT_TABS.find((x) => x === tab) ?? 'overview' }
  } catch {
    return null
  }
}

/** Label keys per route (explicit map: keys stay string literals). Route ids and hash paths are not translated. */
export const ROUTE_LABEL_KEYS: Record<Route, string> = {
  home: 'shell.routes.home',
  inbox: 'shell.routes.inbox',
  bots: 'shell.routes.bots',
  tasks: 'shell.routes.tasks',
  /** Legacy: App turns it into Tasks in the Board view. */
  kanban: 'shell.routes.kanban',
  files: 'shell.routes.files',
  cron: 'shell.routes.cron',
  apps: 'shell.routes.apps',
  settings: 'shell.routes.settings',
  sessions: 'shell.routes.sessions',
  /** Legacy: App turns it into Settings. */
  usage: 'shell.routes.usage',
  profile: 'shell.routes.profile',
  projects: 'projects.title',
  project: 'projects.page'
}

/** The labels in the live UI language (read when used, so plain callers such as the quick search and App follow a language change). */
export const ROUTE_LABELS = {} as Record<Route, string>
for (const r of Object.keys(ROUTE_LABEL_KEYS) as Route[]) {
  Object.defineProperty(ROUTE_LABELS, r, { enumerable: true, get: () => translateLive(ROUTE_LABEL_KEYS[r]) })
}
