import { translateLive } from '../../shared/i18n/errors'

export type Route = 'home' | 'inbox' | 'bots' | 'tasks' | 'kanban' | 'files' | 'cron' | 'apps' | 'settings' | 'sessions' | 'usage' | 'profile'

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
  profile: 'shell.routes.profile'
}

/** The labels in the live UI language (read when used, so plain callers such as the quick search and App follow a language change). */
export const ROUTE_LABELS = {} as Record<Route, string>
for (const r of Object.keys(ROUTE_LABEL_KEYS) as Route[]) {
  Object.defineProperty(ROUTE_LABELS, r, { enumerable: true, get: () => translateLive(ROUTE_LABEL_KEYS[r]) })
}
