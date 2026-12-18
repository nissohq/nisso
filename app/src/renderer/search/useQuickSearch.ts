import type { TFunction } from 'i18next'
import { useEffect, useMemo, useState } from 'react'
import { getI18n } from 'react-i18next'
import type { CronJob } from '../../shared/cron'
import type { SessionListItem } from '../../shared/chat'
import { fold } from '../../shared/fold'
import type { BotName } from '../../shared/home'
import type { NissoApi } from '../../shared/ipc'
import { useT } from '../i18n/I18nProvider'
import type { ProjectView } from '../../shared/projects'
import { useProjects } from '../projects/useProjects'
import { ROUTE_LABELS, type Route } from '../shell/routes'
import { GROUP_LABEL_KEYS, GROUP_ORDER, PER_GROUP, SESSION_DELAY_MS, type SearchGroup, type SearchItem } from './types'
import { useKanban } from '../hooks/useKanban'

interface TaskRow {
  board: string
  id: string
  title: string
  assignee: string | null
}

export interface Sources {
  bots: BotName[]
  cron: CronJob[]
  tasks: TaskRow[]
  sessions: SessionListItem[]
  files: { path: string; name: string }[]
  /** The feature is on: its page can be found. */
  hasProjects?: boolean
  projects?: ProjectView[]
}

export const EMPTY_SOURCES: Sources = { bots: [], cron: [], tasks: [], sessions: [], files: [] }

const match = (q: string, ...fields: (string | null | undefined)[]): boolean => fields.some((f) => !!f && fold(f).includes(q))

/** Pure grouping: local sources are matched accent- and case-insensitively; sessions/files are already server-filtered. */
export function buildGroups(query: string, src: Sources, t: TFunction = getI18n().t.bind(getI18n())): SearchGroup[] {
  const q = fold(query.trim())
  if (!q) return []
  const nameOf = (p: string): string => src.bots.find((b) => b.name === p)?.displayName || p
  const by: Record<string, SearchItem[]> = {
    project: (src.hasProjects ? (src.projects ?? []) : [])
      .filter((p) => match(q, p.name))
      .sort((a, b) => Number(a.archived) - Number(b.archived))
      .map((p) => ({ key: `project:${p.id}`, kind: 'project', title: p.name, target: { type: 'project', id: p.id } })),
    page: (Object.keys(ROUTE_LABELS) as Route[])
      // The page of one project is nowhere without its id.
      .filter((r) => r !== 'project' && (r !== 'projects' || src.hasProjects) && match(q, ROUTE_LABELS[r]))
      .map((r) => ({ key: `page:${r}`, kind: 'page', title: ROUTE_LABELS[r], target: { type: 'page', route: r } })),
    session: src.sessions.map((s) => ({
      key: `session:${s.profile}:${s.id}`,
      kind: 'session',
      title: s.title || s.preview || t('search.session'),
      hint: nameOf(s.profile),
      target: { type: 'session', id: s.id, profile: s.profile, ...(src.hasProjects && s.lineage ? { lineage: s.lineage } : {}) }
    })),
    bot: src.bots
      .filter((b) => match(q, b.displayName, b.name))
      .map((b) => ({ key: `bot:${b.name}`, kind: 'bot', title: b.displayName || b.name, target: { type: 'bot', name: b.name } })),
    cron: src.cron
      .filter((j) => match(q, j.name, j.prompt))
      .map((j) => ({
        key: `cron:${j.profile}:${j.id}`,
        kind: 'cron',
        title: j.name || j.prompt.slice(0, 60),
        hint: nameOf(j.profile),
        target: { type: 'cron', id: j.id }
      })),
    task: src.tasks
      .filter((task) => match(q, task.title))
      .map((task) => ({
        key: `task:${task.board}:${task.id}`,
        kind: 'task',
        title: task.title,
        hint: task.assignee ? nameOf(task.assignee) : task.board,
        target: { type: 'task', board: task.board, id: task.id }
      })),
    file: src.files.map((f) => ({
      key: `file:${f.path}`,
      kind: 'file',
      title: f.name,
      hint: f.path.split('/').filter(Boolean).slice(-2, -1)[0],
      target: { type: 'file', path: f.path }
    }))
  }
  return GROUP_ORDER.map((id) => ({ id, label: t(GROUP_LABEL_KEYS[id]), items: (by[id] ?? []).slice(0, PER_GROUP) })).filter((g) => g.items.length)
}

/** Loads the local sources once (while the palette is mounted) and the server-side ones per debounced query. */
export function useQuickSearch(query: string, api: NissoApi | undefined = window.nisso): SearchGroup[] {
  const { t } = useT()
  const { enabled: hasProjects, projects } = useProjects()
  const kanban = useKanban()
  const [local, setLocal] = useState<Pick<Sources, 'bots' | 'cron' | 'tasks'>>({ bots: [], cron: [], tasks: [] })
  const [remote, setRemote] = useState<{ q: string; sessions: SessionListItem[]; files: Sources['files'] }>({ q: '', sessions: [], files: [] })

  useEffect(() => {
    if (!api) return
    let live = true
    const ok = <T,>(p: Promise<T> | undefined, fallback: T): Promise<T> => (p ?? Promise.resolve(fallback)).catch(() => fallback)
    void ok(api.botProfiles?.(), [] as BotName[]).then((bots) => live && setLocal((l) => ({ ...l, bots })))
    void ok(api.cronJobs?.('all'), [] as CronJob[]).then((cron) => live && setLocal((l) => ({ ...l, cron })))
    void (async () => {
      const boards = await ok(api.boards?.(), [])
      const lists = await Promise.all(
        boards.map(async (b) => {
          const v = await ok(api.board?.(b.slug), null)
          return (v?.columns ?? []).flatMap((c) => c.tasks.map((task) => ({ board: b.slug, id: task.id, title: task.title, assignee: task.assignee })))
        })
      )
      if (live) setLocal((l) => ({ ...l, tasks: lists.flat() }))
    })()
    return () => {
      live = false
    }
  }, [api])

  const q = query.trim()
  useEffect(() => {
    if (!api || !q) {
      setRemote({ q: '', sessions: [], files: [] })
      return
    }
    let live = true
    const timer = setTimeout(async () => {
      const profiles = (local.bots.length ? local.bots.map((b) => b.name) : ['default'])
      const [lists, files] = await Promise.all([
        Promise.all(profiles.map((p) => (api.sessions?.({ profile: p, q }) ?? Promise.resolve([])).catch(() => [] as SessionListItem[]))),
        (api.searchFiles?.(q) ?? Promise.resolve([])).catch(() => [])
      ])
      if (live) setRemote({ q, sessions: lists.flat(), files })
    }, SESSION_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [api, q, local.bots])

  return useMemo(
    () => buildGroups(q, { ...local, tasks: kanban ? local.tasks : [], sessions: remote.q === q ? remote.sessions : [], files: remote.q === q ? remote.files : [], hasProjects, projects }, t),
    [q, local, kanban, remote, hasProjects, projects, t]
  )
}
