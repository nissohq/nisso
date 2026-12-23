import { Plus } from 'lucide-react'
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { SessionListItem } from '../../shared/chat'
import type { DocEntry, DocListing } from '../../shared/docs'
import type { ProjectItems, ProjectSource, ProjectView, TaskRow } from '../../shared/projects'
import { AppCard } from '../apps/AppCard'
import { AppPanel } from '../apps/PreviewPanel'
import { showBotToast } from '../bots/actions/toast'
import { BotPicker } from '../cron/BotPicker'
import { CronDialog } from '../cron/CronDialog'
import { CronSchedule } from '../cron/CronSchedule'
import { DocsList } from '../docs/DocsList'
import { PopMenu, type MenuEntry } from '../docs/parts'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { Board, type BoardColumn } from '../kanban/Board'
import type { BoardCard } from '../kanban/Card'
import { isMobile, isOnMac } from '../mobile/platform'
import { useUnread } from '../sessions/unread'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { SidebarConversation } from '../shell/SidebarConversation'
import { TaskList } from '../tasks/TaskList'
import { TaskPanel } from '../tasks/TaskPanel'
import { errorText } from '../ui/errorText'
import { pathParts, useDocsPlace } from './docsRoot'
import { NewTaskDialog } from './NewTaskDialog'
import { refreshProjects } from './useProjects'
import '../apps/apps.css'
import '../cron/cronSchedule.css'
import '../docs/docs.css'
import '../tasks/tasks.css'
import './projects.css'

export interface TabProps {
  project: ProjectView
  /** Null until the first answer. */
  items: ProjectItems | null
  failed: readonly ProjectSource[]
  reload(): Promise<void>
  /** The button on top of the page does what is put here; left empty: a new conversation. */
  make: RefObject<(() => void) | null>
}

const FAILED_KEYS: Record<ProjectSource, string> = {
  sessions: 'projects.failed.sessions',
  docs: 'projects.failed.docs',
  tasks: 'projects.failed.tasks',
  jobs: 'projects.failed.jobs',
  apps: 'projects.failed.apps'
}

/** A source that could not be read: this is not the same as nothing in it. */
export function FailedLine({ source, hasRows, onRetry }: { source: ProjectSource; hasRows: boolean; onRetry: () => unknown }) {
  const { t } = useT()
  return (
    <p className="pj-failed" role="alert">
      <span>{hasRows ? t('projects.failed.some') : t(FAILED_KEYS[source])}</span>
      <button type="button" className="btn-outline" onClick={() => void onRetry()}>
        {t('projects.sidebar.retry')}
      </button>
    </p>
  )
}

export const newestFirst = (rows: readonly SessionListItem[]): SessionListItem[] => [...rows].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))

/** What every tab has in common: the error line, the first loading and the empty state. */
export function Tab({ source, items, failed, reload, empty, bar, children }: Omit<TabProps, 'project' | 'make'> & { source: ProjectSource; empty: string; bar?: ReactNode; children: ReactNode }) {
  const { t } = useT()
  const isShort = failed.includes(source)
  const isEmpty = !items?.[source].length
  return (
    <>
      {bar}
      {isShort && <FailedLine source={source} hasRows={!isEmpty} onRetry={reload} />}
      {!items ? <p className="pj-empty">{t('common.loading')}</p> : isEmpty ? !isShort && <p className="pj-empty">{empty}</p> : children}
    </>
  )
}

/** "All bots" over the rows of a tab. */
function useBotFilter<T>(rows: readonly T[], botOf: (row: T) => string | null | undefined): { picker: ReactNode; shown: T[] } {
  const nameOf = useBotNames()
  const [picked, setPicked] = useState('')
  const counts = new Map<string, number>()
  for (const r of rows) {
    const b = botOf(r)
    if (b) counts.set(b, (counts.get(b) ?? 0) + 1)
  }
  const bots = [...counts].map(([id, count]) => ({ id, label: nameOf(id), count })).sort((a, b) => a.label.localeCompare(b.label))
  // The last row of the picked bot may be gone.
  const bot = counts.has(picked) ? picked : ''
  return { picker: <BotPicker bots={bots} total={rows.length} value={bot} onChange={setPicked} />, shown: rows.filter((r) => !bot || botOf(r) === bot) }
}

function remembered<V extends string>(key: string, values: readonly V[], first: V): V {
  try {
    return values.find((v) => v === localStorage.getItem(key)) ?? first
  } catch {
    return first
  }
}

/** Which of two views is shown; kept for the next project, too. */
function useRemembered<V extends string>(key: string, values: readonly V[], first: V): [V, (v: V) => void] {
  const [value, setValue] = useState(() => remembered(key, values, first))
  return [
    value,
    (v) => {
      setValue(v)
      try {
        localStorage.setItem(key, v)
      } catch {
        /* not remembered */
      }
    }
  ]
}

function Segments<V extends string>({ label, options, value, onChange }: { label: string; options: readonly (readonly [V, string])[]; value: V; onChange: (v: V) => void }) {
  return (
    <div className="cs-seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  )
}

const fail = (e: unknown): void => showBotToast({ tone: 'bad', text: errorText(e) })

// ---- conversations ----

export function SessionsTab({ items, failed, reload }: TabProps) {
  const { t } = useT()
  const unread = useUnread()
  const rows = useMemo(() => newestFirst(items?.sessions ?? []), [items])
  const { picker, shown } = useBotFilter(rows, (s) => s.profile || 'default')
  return (
    <Tab source="sessions" items={items} failed={failed} reload={reload} empty={t('projects.empty.sessions')} bar={rows.length > 0 && <div className="pj-bar">{picker}</div>}>
      <div className="pj-card">
        {shown.map((s) => (
          <SidebarConversation key={`${s.profile}:${s.id}`} row={s} selected={false} unread={unread.ids.has(s.id)} detailed onChanged={() => void reload()} />
        ))}
      </div>
    </Tab>
  )
}

// ---- documents ----

const DOCS_VIEW = 'nisso.project.docs.view'
const none = (): void => {}

/** On the phone the open folder is in the address, so that back and a reload keep it. */
export interface DocsPlace {
  /** The folders from that of the project on. */
  names: string[]
  onOpen(names: string[]): void
}

export function DocsTab({ project, items, failed, reload, make, place }: TabProps & { place?: DocsPlace }) {
  const { t } = useT()
  const nav = useNav()
  const nameOf = useBotNames()
  const { root, isFailed: isRootFailed, retry: retryRoot } = useDocsPlace()
  const [view, setView] = useRemembered(DOCS_VIEW, ['list', 'grid'], 'list')
  // A folder in that of the project; null: the project's own.
  const [ownSub, setSub] = useState<{ path: string; names: string[] } | null>(null)
  const names = place?.names
  const sub = names ? (names.length ? { path: root && [root, project.folder, ...names].join('/'), names } : null) : ownSub
  const [listing, setListing] = useState<DocListing | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [isNaming, setNaming] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: DocEntry } | null>(null)
  const dir = sub?.path
  const asked = useRef(0)

  const loadSub = useCallback(async () => {
    if (!dir) return
    const n = ++asked.current
    const r = await Promise.resolve()
      .then(() => window.nisso.docsList(dir, false))
      .catch((e): DocListing => ({ entries: [], error: errorText(e) }))
    if (n === asked.current) setListing(r)
  }, [dir])
  // `items` is another object after every look at the project.
  useEffect(() => void loadSub(), [loadSub, items])

  const go = (to: typeof sub): void => {
    if (place) return place.onOpen(to?.names ?? [])
    setListing(null)
    setCursor(null)
    setNaming(false)
    asked.current++
    setSub(to)
  }
  const changed = (): void => {
    void reload()
    void loadSub()
    void refreshProjects()
  }
  /** Where something new goes; the folder of the project is made when it is not there yet. */
  const target = async (): Promise<string> => {
    const path = dir ?? (await window.nisso.projectFolder(project.id))
    if (!path) throw new Error(t('projects.docs.noFolder'))
    return path
  }
  const isMaking = useRef(false)
  const newDoc = async (): Promise<void> => {
    if (isMaking.current) return
    isMaking.current = true
    try {
      const path = await window.nisso.docCreate(await target(), t('docs.page.untitled'))
      changed()
      nav.openFile(path)
    } catch (e) {
      fail(e)
    }
    isMaking.current = false
  }
  // Documents are written on the computer only.
  const canWrite = !isMobile() && !project.archived
  useImperativeHandle<(() => void) | null, (() => void) | null>(make, () => (canWrite ? () => void newDoc() : null))
  const newFolder = async (name: string): Promise<void> => {
    setNaming(false)
    // Enter takes the field away, which then also loses the focus: the name comes twice.
    if (!isNaming || !name.trim()) return
    try {
      await window.nisso.docMkdir(await target(), name.trim())
      changed()
    } catch (e) {
      fail(e)
    }
  }

  const entries = (sub ? listing?.entries : items?.docs) ?? []
  const open = (e: DocEntry): void => (e.isDir ? go({ path: e.path, names: [...(sub?.names ?? []), e.name] }) : nav.openFile(e.path))
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.target !== ev.currentTarget || !entries.length) return
    const at = entries.findIndex((e) => e.path === cursor)
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') setCursor(entries[Math.min(at + 1, entries.length - 1)].path)
    else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') setCursor(entries[Math.max(at - 1, 0)].path)
    else if (ev.key === 'Enter' && at >= 0) open(entries[at])
    else return
    ev.preventDefault()
  }
  const menuFor = (e: DocEntry): MenuEntry[] => [
    { label: t('docs.menu.open'), ico: '↵', onSelect: () => open(e) },
    ...(!isOnMac() ? [] : [{ label: t('docs.menu.reveal'), ico: '⌕', onSelect: () => void window.nisso.revealInFinder(e.path).catch(fail) }])
  ]

  const path = [...pathParts(root, t('docs.page.title')), ...project.folder.split('/'), ...(sub?.names ?? [])]
  // Those from the project's folder on can be opened; the last one is open.
  const firstOpen = path.length - 1 - (sub?.names.length ?? 0)
  const jump = (i: number): void => {
    const names = sub?.names ?? []
    const depth = i - firstOpen
    if (depth === 0 || !sub) return go(null)
    const up = names.length - depth
    go({ path: sub.path.split('/').slice(0, -up).join('/'), names: names.slice(0, depth) })
  }
  const list = (
    <DocsList
      plain
      view={isNaming || place ? 'list' : view}
      entries={entries}
      loading={sub ? listing === null : false}
      truncated={!!listing?.truncated && !!sub}
      checked={[]}
      cursor={cursor}
      favorites={[]}
      renaming={null}
      newFolder={isNaming}
      mobile={isMobile()}
      names={nameOf}
      menuOpen={menu?.entry.path ?? null}
      onKeyDown={onKeyDown}
      onCheck={none}
      onClick={open}
      onOpen={none}
      // On the phone it would only open the document, as a touch on the row does.
      onMenu={(entry, x, y) => !place && setMenu({ entry, x, y })}
      onFavorite={none}
      onRename={none}
      onNewFolder={(name) => void newFolder(name)}
      onDragStart={none}
      onDragEnd={none}
      dropProps={() => ({})}
      dragOver={null}
    />
  )
  return (
    <>
      {!place && <div className="pj-bar">
        <nav className="pj-path" aria-label={t('docs.page.path')}>
          {path.map((name, i) => (
            <span key={i}>
              {i > 0 && ' / '}
              {i >= firstOpen && i < path.length - 1 ? (
                <button type="button" onClick={() => jump(i)}>
                  {name}
                </button>
              ) : (
                name
              )}
            </span>
          ))}
        </nav>
        {canWrite && (
          <button type="button" className="btn-outline pj-folder-new" onClick={() => setNaming(true)}>
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            {t('projects.docs.newFolder')}
          </button>
        )}
        <Segments label={t('docs.page.view')} options={[['list', t('docs.page.viewList')], ['grid', t('docs.page.viewGrid')]]} value={view} onChange={setView} />
      </div>}
      {sub && !dir && isRootFailed ? (
        // Without the root there is no path to ask for.
        <FailedLine source="docs" hasRows={false} onRetry={retryRoot} />
      ) : sub ? (
        <>
          {listing?.error && <FailedLine source="docs" hasRows={entries.length > 0} onRetry={loadSub} />}
          {!(listing?.error && entries.length === 0) && list}
        </>
      ) : isNaming ? (
        list
      ) : (
        <Tab source="docs" items={items} failed={failed} reload={reload} empty={t('projects.empty.docs')}>
          {list}
        </Tab>
      )}
      {menu && <PopMenu x={menu.x} y={menu.y} items={menuFor(menu.entry)} onClose={() => setMenu(null)} label={menu.entry.name} />}
    </>
  )
}

// ---- tasks ----

const TASKS_VIEW = 'nisso.project.tasks.view'
const HIDE_WHEN_EMPTY = new Set(['triage', 'scheduled', 'ready', 'done'])
const cardKey = (c: { board: string; id: string }): string => `${c.board}:${c.id}`

export function TasksTab({ project, items, failed, reload, make }: TabProps) {
  const { t } = useT()
  const host = usePaneHost()
  const nameOf = useBotNames()
  const [picked, setView] = useRemembered(TASKS_VIEW, ['board', 'list'], 'board')
  // The phone has the list only.
  const view = isMobile() ? 'list' : picked
  const [isNew, setNew] = useState(false)
  const [open, setOpen] = useState<{ board: string; id: string } | null>(null)
  const [panelRefresh, setPanelRefresh] = useState(0)
  // Cards on their way to another column, by what they are moved to.
  const [moves, setMoves] = useState<Record<string, string>>({})
  useImperativeHandle(make, () => () => setNew(true))

  const tasks = useMemo(() => (items?.tasks ?? []).map((x): TaskRow => ({ ...x, status: moves[cardKey(x)] ?? x.status })), [items, moves])
  const { picker, shown } = useBotFilter(tasks, (x) => x.assignee)
  const columns = useMemo(() => {
    const by = new Map<string, BoardCard[]>()
    for (const x of shown) by.set(x.status, [...(by.get(x.status) ?? []), x])
    return [...by].map(([name, cards]): BoardColumn => ({ name, tasks: cards }))
  }, [shown])

  const move = async (card: BoardCard, to: string): Promise<void> => {
    const key = cardKey(card)
    setMoves((m) => ({ ...m, [key]: to }))
    try {
      await window.nisso.updateTask(card.board, card.id, { status: to })
      await reload()
    } catch (e) {
      showBotToast({ tone: 'bad', text: `${card.title}: ${errorText(e)}` })
    }
    setMoves((m) => {
      const { [key]: own, ...rest } = m
      return own === to ? rest : m
    })
    setPanelRefresh((n) => n + 1)
  }

  const closePanel = useCallback(() => setOpen(null), [])
  const opened = open ? cardKey(open) : null
  // The card gets the focus back from the panel.
  useEffect(() => {
    if (!opened) return
    const onKey = (e: globalThis.KeyboardEvent): void => {
      const el = e.target as HTMLElement | null
      // In a text field Escape belongs to the field.
      if (e.key === 'Escape' && !(el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) closePanel()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      Array.from(document.querySelectorAll<HTMLElement>('[data-card-key]')).find((n) => n.dataset.cardKey === opened)?.focus()
    }
  }, [opened, closePanel])
  const openCard = (board: string, id: string, mod: boolean): void => {
    if (mod || isMobile()) host.openTask(board, id)
    else setOpen(opened === cardKey({ board, id }) ? null : { board, id })
  }

  return (
    <>
      <div className="pj-split">
        <div className="pj-split-main">
          <Tab
            source="tasks"
            items={items}
            failed={failed}
            reload={reload}
            empty={t('projects.empty.tasks')}
            bar={
              tasks.length > 0 && (
                <div className="pj-bar">
                  {picker}
                  <span className="pj-grow" />
                  {!isMobile() && <Segments label={t('pages.tasks.view')} options={[['list', t('pages.tasks.viewList')], ['board', t('pages.tasks.viewBoard')]]} value={view} onChange={setView} />}
                </div>
              )
            }
          >
            {view === 'list' ? (
              <TaskList cards={shown} selectedKey={opened} onOpen={openCard} nameOf={nameOf} />
            ) : (
              <div className="tk-board">
                <Board columns={columns} selectedKey={opened} onOpen={openCard} onMove={(c, to) => void move(c, to)} nameOf={nameOf} hideWhenEmpty={HIDE_WHEN_EMPTY} />
              </div>
            )}
          </Tab>
        </div>
        {open && (
          <aside className="tk-panel" aria-label={t('pages.tasks.panel')}>
            <TaskPanel key={opened} board={open.board} taskId={open.id} refreshKey={panelRefresh} onClose={closePanel} onChanged={() => void reload()} />
          </aside>
        )}
      </div>
      {isNew && (
        <NewTaskDialog
          projectId={project.id}
          onClose={() => setNew(false)}
          onMade={() => {
            void reload()
            void refreshProjects()
          }}
        />
      )}
    </>
  )
}

// ---- scheduled jobs ----

export function JobsTab({ project, items, failed, reload, make }: TabProps) {
  const { t } = useT()
  const [isNew, setNew] = useState(false)
  useImperativeHandle(make, () => () => setNew(true))
  const closeNew = useCallback(() => setNew(false), [])
  const again = useCallback(() => void reload(), [reload])
  return (
    <>
      <Tab source="jobs" items={items} failed={failed} reload={reload} empty={t('projects.empty.jobs')}>
        <CronSchedule scope={{ jobs: items?.jobs ?? null, reload: again }} />
      </Tab>
      {isNew && (
        <CronDialog
          projectId={project.id}
          onClose={closeNew}
          onSaved={() => {
            again()
            void refreshProjects()
          }}
        />
      )}
    </>
  )
}

// ---- apps ----

export function AppsTab({ items, failed, reload }: TabProps) {
  const { t } = useT()
  const nameOf = useBotNames()
  const [picked, setPicked] = useState<string | null>(null)
  const close = useCallback(() => setPicked(null), [])
  const app = items?.apps.find((a) => a.slug === picked)
  return (
    <div className="ap-page pj-split">
      <div className="pj-split-main">
        <Tab source="apps" items={items} failed={failed} reload={reload} empty={t('projects.empty.apps')}>
          <div className="ap-grid">
            {items?.apps.map((a) => (
              <AppCard key={a.slug} app={a} readOnly={isMobile()} selected={a.slug === picked} onSelect={() => setPicked(a.slug)} />
            ))}
          </div>
        </Tab>
      </div>
      {app && <AppPanel key={app.slug} app={app} botName={nameOf(app.profile)} onClose={close} />}
    </div>
  )
}
