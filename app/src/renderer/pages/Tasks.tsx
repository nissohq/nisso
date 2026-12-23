import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BoardInfo } from '../../shared/home'
import { useServerRecovery } from '../hooks/useServerRecovery'
import { useT } from '../i18n/I18nProvider'
import { Board, type BoardColumn } from '../kanban/Board'
import type { BoardCard } from '../kanban/Card'
import { useBotNames } from '../hooks/useBotNames'
import { errorText } from '../ui/errorText'
import { BotPicker } from '../cron/BotPicker'
import { TaskList } from '../tasks/TaskList'
import { TaskPanel } from '../tasks/TaskPanel'
import { ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects } from '../projects/useProjects'
import { usePaneHost } from '../shell/PaneHost'
import { OtherWorkList } from '../machines/OtherWorkList'
import '../cron/cronSchedule.css'
import '../tasks/tasks.css'

const STORE_KEY = 'nisso.kanban.board'
const ALL = 'all'
const VIEW_KEY = 'nisso.tasks.view'

type View = 'list' | 'board'

function rememberedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === 'board' ? 'board' : 'list'
  } catch {
    return 'list'
  }
}
/** "Open on the Kanban" from a bot's ⋯ menu leaves the bot here once; the first Tasks mount filters to it. */
export const TASKS_BOT_KEY = 'nisso.tasks.botOnce'
function takeBotFilter(): string {
  try {
    const v = localStorage.getItem(TASKS_BOT_KEY) || ''
    if (v) localStorage.removeItem(TASKS_BOT_KEY)
    return v
  } catch {
    return ''
  }
}
const BOARDS_REFRESH_MS = 5 * 60_000
const BOARDS_RETRY_MS = 10_000

function remembered(): string {
  try {
    return localStorage.getItem(STORE_KEY) || ALL
  } catch {
    return ALL
  }
}

function remember(v: string): void {
  try {
    localStorage.setItem(STORE_KEY, v)
  } catch {
    /* storage unavailable: the choice just is not remembered */
  }
}

const cardKey = (board: string, id: string) => `${board}:${id}`

/** Puts cards whose PATCH is still in flight into their target column, so a reload cannot snap them back. */
function overlayPending(cols: BoardColumn[], pending: Map<string, string>): BoardColumn[] {
  if (pending.size === 0) return cols
  const out = cols.map((c) => ({ ...c, tasks: [...c.tasks] }))
  for (const [key, to] of pending) {
    let card: BoardCard | undefined
    for (const c of out) {
      const i = c.tasks.findIndex((t) => cardKey(t.board, t.id) === key)
      if (i >= 0) {
        if (c.name === to) {
          card = undefined
          break
        }
        card = c.tasks.splice(i, 1)[0]
        break
      }
    }
    if (!card) continue
    const moved = { ...card, status: to }
    const dest = out.find((c) => c.name === to)
    if (dest) dest.tasks.push(moved)
    else out.push({ name: to, tasks: [moved] })
  }
  return out
}

/** The tasks page: the engine kanban boards as a status-grouped list or a board (columns), with the shared task panel. */
export function Tasks({ server = 'up', compact = false }: { server?: 'up' | 'down'; compact?: boolean }) {
  const api = window.nisso
  const { t } = useT()
  const pane = usePaneHost()
  const [boards, setBoards] = useState<BoardInfo[] | null>(null)
  const [selected, setSelected] = useState(remembered)
  const [columns, setColumns] = useState<BoardColumn[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<{ board: string; id: string } | null>(null)
  const seq = useRef(0)
  const pendingMoves = useRef(new Map<string, string>())
  const [panelRefresh, setPanelRefresh] = useState(0)
  const returnFocus = useRef<string | null>(null)
  const hasList = useRef(false)
  const recovered = useServerRecovery(server)
  // Bumped by the 5-min refresh and the retry after a failure.
  const [boardsTick, setBoardsTick] = useState(0)
  // Bumped on every successful board list fetch: the shown boards are reloaded even if the list is unchanged.
  const [listVersion, setListVersion] = useState(0)

  useEffect(() => {
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    api
      .boards()
      .then((b) => {
        if (!live) return
        hasList.current = true
        setBoards(b)
        setListVersion((v) => v + 1)
      })
      .catch(() => {
        if (!live) return
        // A failed refresh keeps the board list we already have.
        if (!hasList.current) setFailed(true)
        retry = setTimeout(() => setBoardsTick((t) => t + 1), BOARDS_RETRY_MS)
      })
    const refresh = setInterval(() => setBoardsTick((t) => t + 1), BOARDS_REFRESH_MS)
    return () => {
      live = false
      if (retry) clearTimeout(retry)
      clearInterval(refresh)
    }
  }, [api, recovered, boardsTick])

  // A remembered board that no longer exists falls back to all boards.
  // Where there are projects, every board is read: a task can be in a project without being on its board.
  const { enabled: hasProjects, projects, byId, taskIn } = useProjects()
  const current = hasProjects || (boards && selected !== ALL && !boards.some((b) => b.slug === selected)) ? ALL : selected
  const shown = boards ? (current === ALL ? boards : boards.filter((b) => b.slug === current)) : null
  const shownKey = shown?.map((b) => b.slug).join('\n') ?? null

  const load = useCallback(async () => {
    if (!shown) return
    const my = ++seq.current
    try {
      const views = await Promise.all(shown.map((b) => api.board(b.slug)))
      if (my !== seq.current) return
      const merged = new Map<string, BoardCard[]>()
      views.forEach((v, i) => {
        const b = shown[i]
        for (const c of v.columns) {
          const list = merged.get(c.name) ?? []
          for (const t of c.tasks) list.push({ ...t, board: b.slug, boardName: b.name, boardLabel: current === ALL ? b.name : undefined })
          merged.set(c.name, list)
        }
      })
      setColumns(overlayPending([...merged].map(([name, tasks]) => ({ name, tasks })), pendingMoves.current))
      setFailed(false)
    } catch {
      if (my === seq.current) setFailed(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, shownKey, current])

  // Reload on every new board list too (same boards after a refresh or a server recovery).
  useEffect(() => {
    void load()
  }, [load, listVersion])

  useEffect(
    () =>
      api.onBoardChanged((slug) => {
        if (shown?.some((b) => b.slug === slug)) void load()
      }),
    [api, shown, load]
  )

  const [moveErrors, setMoveErrors] = useState<{ key: string; text: string }[]>([])

  /** Optimistic move; a refusal puts the card back and shows the engine's message. Moves may overlap. */
  async function moveCard(card: BoardCard, to: string) {
    const key = cardKey(card.board, card.id)
    setMoveErrors((l) => l.filter((x) => x.key !== key))
    pendingMoves.current.set(key, to)
    setColumns((cols) => (cols ? overlayPending(cols, new Map([[key, to]])) : cols))
    try {
      await api.updateTask(card.board, card.id, { status: to })
    } catch (e) {
      setMoveErrors((l) => [...l.filter((x) => x.key !== key), { key, text: `${card.title}: ${errorText(e)}` }])
    } finally {
      if (pendingMoves.current.get(key) === to) pendingMoves.current.delete(key)
    }
    void load()
    setPanelRefresh((n) => n + 1)
  }

  const closePanel = useCallback(() => setOpen(null), [])

  // After the panel closes, focus goes back to the card that was selected.
  useEffect(() => {
    if (open || !returnFocus.current) return
    const key = returnFocus.current
    returnFocus.current = null
    const el = Array.from(document.querySelectorAll<HTMLElement>('[data-card-key]')).find((n) => n.dataset.cardKey === key)
    el?.focus()
  }, [open])

  useEffect(() => {
    if (open) returnFocus.current = cardKey(open.board, open.id)
  }, [open])

  // Esc closes the panel; in a text field Esc belongs to the field (it cancels the edit).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const el = e.target as HTMLElement | null
      if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) return
      closePanel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, closePanel])

  function openCard(board: string, id: string, mod: boolean) {
    // On the phone every tap opens the task as a sheet; there is no side panel.
    if (compact) {
      pane.openTask(board, id)
      return
    }
    // Cmd/Ctrl+click still opens a tab; a plain click shows the sheet in the side panel (again: closes it).
    if (mod) pane.openTask(board, id)
    else setOpen((o) => (o && o.board === board && o.id === id ? null : { board, id }))
  }

  const [view, setViewState] = useState<View>(rememberedView)
  const [bot, setBot] = useState(takeBotFilter)
  const nameOf = useBotNames()
  const bots = useMemo(() => [...new Set((columns ?? []).flatMap((c) => c.tasks.map((t) => t.assignee).filter((a): a is string => !!a)))].sort(), [columns])
  const [project, setProject] = useState<ProjectChoice>('all')
  const [ownBoard, setOwnBoard] = useState('')
  const isChosen = useProjectChoice(project)
  // A board that belongs to no project is picked by its name.
  const ownBoards = hasProjects ? (boards ?? []).filter((b) => !projects.some((p) => p.board === b.slug)).map((b) => ({ id: b.slug, name: b.name })) : []
  const boardNow = ownBoards.some((b) => b.id === ownBoard) ? ownBoard : ''
  const ofBot = (t: BoardCard) => !bot || t.assignee === bot
  const shownColumns =
    columns?.map((c) => ({
      ...c,
      tasks: !hasProjects
        ? c.tasks.filter(ofBot)
        : c.tasks.filter((t) => ofBot(t) && (boardNow ? t.board === boardNow : isChosen(taskIn(t.board, t.id)))).map((t) => {
            const of = byId(taskIn(t.board, t.id))
            return of ? { ...t, project: of.id, boardLabel: undefined } : t
          })
    })) ?? null
  const filter = hasProjects && boards && (
    <ProjectFilter
      value={project}
      onChange={(v) => {
        setProject(v)
        setOwnBoard('')
      }}
      others={ownBoards}
      other={boardNow}
      onOther={(slug) => {
        setProject('all')
        setOwnBoard(slug)
      }}
    />
  )
  const unknown = hasProjects && !boardNow && <ProjectUnknown choice={project} of={(columns ?? []).flatMap((c) => c.tasks.filter(ofBot).map((t) => taskIn(t.board, t.id)))} />
  const allCards = (shownColumns ?? []).flatMap((c) => c.tasks)
  function setView(v: View) {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* storage unavailable: the view is just not remembered */
    }
  }

  function choose(v: string) {
    setSelected(v)
    remember(v)
  }

  if (!compact) {
    return (
      <div className="tk-page">
        <div className="tk-main">
          <div className={hasProjects ? 'tk-head has-projects' : 'tk-head'}>
            <h1>{t('pages.tasks.title')}</h1>
            <span className="tk-grow" />
            {filter}
            {boards && !hasProjects && (
              <span className="tk-pick">
                <select aria-label={t('pages.tasks.board')} value={current} onChange={(e) => choose(e.target.value)}>
                  <option value={ALL}>{t('pages.tasks.allBoards')}</option>
                  {boards.map((b) => (
                    <option key={b.slug} value={b.slug}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </span>
            )}
            {hasProjects ? (
              <BotPicker bots={(bot && !bots.includes(bot) ? [bot, ...bots] : bots).map((b) => ({ id: b, label: nameOf(b) }))} value={bot} onChange={setBot} />
            ) : (
              <span className="tk-pick">
                <select aria-label={t('pages.tasks.bot')} value={bot} onChange={(e) => setBot(e.target.value)}>
                  <option value="">{t('pages.tasks.allBots')}</option>
                  {bots.map((b) => (
                    <option key={b} value={b}>
                      {nameOf(b)}
                    </option>
                  ))}
                </select>
              </span>
            )}
            <div className="cs-seg" role="group" aria-label={t('pages.tasks.view')}>
              <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}>{t('pages.tasks.viewList')}</button>
              <button type="button" aria-pressed={view === 'board'} onClick={() => setView('board')}>{t('pages.tasks.viewBoard')}</button>
            </div>
          </div>
          {moveErrors.map((m) => (
            <p key={m.key} className="tk-err" role="alert">
              {m.text}
              <span className="tk-grow" />
              <button type="button" aria-label={t('pages.tasks.dismissMessage')} onClick={() => setMoveErrors((l) => l.filter((x) => x.key !== m.key))}>×</button>
            </p>
          ))}
          <OtherWorkList of="tasks" />
          {unknown}
          {failed ? (
            <p className="tk-empty tk-pad">{t('common.unavailable')}</p>
          ) : (
            shownColumns &&
            (view === 'list' ? (
              <TaskList nameOf={nameOf} cards={allCards} selectedKey={open ? cardKey(open.board, open.id) : null} onOpen={openCard} />
            ) : (
              <div className="tk-board">
                <Board nameOf={nameOf} columns={shownColumns} selectedKey={open ? cardKey(open.board, open.id) : null} onOpen={openCard} onMove={(c, to) => void moveCard(c, to)} />
              </div>
            ))
          )}
        </div>
        {open && (
          <aside className="tk-panel" aria-label={t('pages.tasks.panel')}>
            <TaskPanel key={cardKey(open.board, open.id)} board={open.board} taskId={open.id} refreshKey={panelRefresh} onClose={closePanel} onChanged={() => void load()} />
          </aside>
        )}
      </div>
    )
  }

  // The phone: the same list; a tap opens the task as a sheet.
  return (
    <div className="m-tasks">
      {(filter || (boards && boards.length > 1) || bots.length > 1 || bot) && (
        <div className="m-filters">
          {filter}
          {!hasProjects && boards && boards.length > 1 && (
            <select className="m-chip-select" aria-label={t('pages.tasks.board')} value={current} onChange={(e) => choose(e.target.value)}>
              <option value={ALL}>{t('pages.tasks.allBoards')}</option>
              {boards.map((b) => (
                <option key={b.slug} value={b.slug}>
                  {b.name}
                </option>
              ))}
            </select>
          )}
          {(bots.length > 1 || bot) && (
            <select className="m-chip-select" aria-label={t('pages.tasks.bot')} value={bot} onChange={(e) => setBot(e.target.value)}>
              <option value="">{t('pages.tasks.allBots')}</option>
              {bots.map((b) => (
                <option key={b} value={b}>
                  {nameOf(b)}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {unknown}
      {failed ? <p className="muted-line">{t('common.unavailable')}</p> : shownColumns && <TaskList nameOf={nameOf} cards={allCards} onOpen={openCard} />}
    </div>
  )
}
