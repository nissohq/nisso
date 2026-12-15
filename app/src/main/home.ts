import { botLabel } from '../shared/main-bot'
import type { BoardInfo, BoardView as BoardViewOut, BotName, BotStatus, SessionRow, SessionTask, StuckTask, TaskCard, TaskDetail, TaskPatch, TaskInfo } from '../shared/home'
import { EngineHttpError, type EngineHttp } from './engine-api/http'
import { currentOwnerName } from './prefs'
import { stripReplyLanguage, withReplyLanguage } from './reply-language'
import { sessionLineage } from './session-lineage'
import { readSessionList, sessionListError } from './engine-api/session-store'
import { LocalizedError } from '../shared/i18n/errors'
import { stripNotes } from '../shared/projects'
import { IDENTITY } from '../shared/identity'
import { APP_NAMES } from '../shared/coexist'
import { ownProfiles } from '../shared/sharing'

type Http = Pick<EngineHttp, 'get' | 'getBinary'> & Partial<Pick<EngineHttp, 'send'>>

const K = '/api/plugins/kanban'

/** A card the app creates (28: the wizard's welcome card; one made in a project). */
export interface NewTask {
  title: string
  body?: string
  assignee?: string
  status: 'ready'
}
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic)$/i

interface Profile { name: string; display_name?: string | null }
interface Board { slug: string; archived?: boolean }
interface Worker { task_title?: string; profile?: string; task_assignee?: string; started_at?: number; last_heartbeat_at?: number }
interface BoardView { columns?: { name: string; tasks?: { title?: string; assignee?: string | null }[] }[] }

const STATUSES = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done', 'archived']

const MISSING = { board: 'home.missingBoard', id: 'home.missingId' } as const
const needId = (v: unknown, what: keyof typeof MISSING): string => {
  if (typeof v !== 'string' || !v.trim()) throw new LocalizedError(MISSING[what])
  return v
}

/** 400/409 from the engine carry a user-facing `detail`; surface it. */
function engineRefusal(e: unknown): unknown {
  if (e instanceof EngineHttpError && e.status === 404) return new LocalizedError('home.taskNotFound')
  if (!(e instanceof EngineHttpError) || (e.status !== 400 && e.status !== 409)) return e
  let d = ''
  try {
    const x = JSON.parse(e.body)?.detail
    if (typeof x === 'string') d = x
  } catch {
    /* not json */
  }
  return new LocalizedError('home.refused', { detail: d || `HTTP ${e.status}` })
}

const RANK = { working: 0, stuck: 1, idle: 2 } as const
/** How long bots() waits for a board view's blocked-task titles. */
const TITLE_WAIT_MS = 1_500
const wait = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.())

/**
 * Tasks with an active kanban diagnostic on every non-archived board, most severe first.
 * `strict`: a failing board request rejects instead of counting as "no diagnostics" (the inbox poller must not
 * mistake an outage for "all clear").
 */
export async function fetchStuckTasks(http: Pick<EngineHttp, 'get'>, { strict = false }: { strict?: boolean } = {}): Promise<StuckTask[]> {
  const { boards: list } = await http.get<{ boards?: Board[] }>(`${K}/boards`).then((r) => {
    if (strict && !Array.isArray(r?.boards)) throw new LocalizedError('home.boardsMissing')
    return { boards: r?.boards ?? [] }
  })
  const SEV = { warning: 0, error: 1, critical: 2 } as const
  type Diag = { kind?: string; severity?: string; title?: string; detail?: string; last_seen_at?: number }
  const out: StuckTask[] = []
  await Promise.all(
    list
      .filter((b) => !b.archived)
      .map(async ({ slug }) => {
        const r = await http
          .get<{ diagnostics?: { task_id: string; task_title?: string | null; task_status?: string | null; task_assignee?: string | null; diagnostics?: Diag[] }[] }>(
            `${K}/diagnostics`,
            { board: slug }
          )
          .catch((e) => {
            if (strict) throw e
            return { diagnostics: [] }
          })
        for (const row of r.diagnostics ?? []) {
          const ds = (row.diagnostics ?? []).filter((d) => d && typeof d.kind === 'string')
          if (!row.task_id || ds.length === 0) continue
          const sev = (d: Diag) => SEV[(d.severity as keyof typeof SEV) ?? 'warning'] ?? 0
          const top = [...ds].sort((a, b) => sev(b) - sev(a) || (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0))[0]
          out.push({
            board: slug,
            id: row.task_id,
            title: row.task_title || row.task_id,
            assignee: row.task_assignee ?? null,
            status: row.task_status ?? '',
            kind: top.kind!,
            severity: (['warning', 'error', 'critical'].includes(top.severity ?? '') ? top.severity : 'warning') as StuckTask['severity'],
            title_en: top.title ?? '',
            detail: top.detail ?? '',
            at: typeof top.last_seen_at === 'number' ? top.last_seen_at : 0,
            more: ds.length - 1
          })
        }
      })
  )
  const rank = { critical: 0, error: 1, warning: 2 }
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || b.at - a.at)
}

/** The task's `created_by` (who made it); rejects when the task cannot be read. */
export async function fetchTaskCreator(http: Pick<EngineHttp, 'get'>, board: string, taskId: string): Promise<string | null> {
  const r = await http.get<{ task?: { created_by?: string | null } }>(`${K}/tasks/${encodeURIComponent(taskId)}`, { board })
  if (!r?.task) throw new LocalizedError('home.taskUnreadable')
  return r.task.created_by ?? null
}

export function createHome(http: Http, { titleWaitMs = TITLE_WAIT_MS, storeRetrySleep }: { titleWaitMs?: number; storeRetrySleep?: (ms: number) => Promise<void> } = {}) {
  const storeRetry = storeRetrySleep ? { sleep: storeRetrySleep } : {}
  /**
   * One fan-out at a time: concurrent callers (Home, inbox… all ask at startup) share it,
   * instead of each queueing its own requests behind the others on the dashboard.
   */
  let botsInFlight: Promise<BotStatus[]> | null = null
  function bots(): Promise<BotStatus[]> {
    botsInFlight ??= loadBots().finally(() => {
      botsInFlight = null
    })
    return botsInFlight
  }

  /** Last blocked-task titles seen per board (assignee -> title), for when the board view is slow. */
  const blockedTitles = new Map<string, Map<string, string>>()

  /**
   * Blocked tasks of one board, assignee -> title. `/stats` (one GROUP BY) says who has a blocked task;
   * only then is the full `/board` view fetched, for the titles. The board view computes diagnostics for
   * every task and is the heaviest kanban read: the dashboard answers them one after another, so at
   * startup (feed snapshots, session tasks… all reading every board) waiting for them made the bot list
   * take 10-20+ s. The titles get `titleWaitMs`; a slower view fills them in for the next call.
   */
  async function blockedOf(slug: string): Promise<Map<string, string | undefined>> {
    const out = new Map<string, string | undefined>()
    const stats = await http
      .get<{ by_assignee?: Record<string, Record<string, number>> }>(`${K}/stats`, { board: slug })
      .catch(() => null)
    const who = stats?.by_assignee ? Object.entries(stats.by_assignee).filter(([, c]) => (c?.blocked ?? 0) > 0).map(([n]) => n) : null
    if (who?.length === 0) return out
    const view = http.get<BoardView>(`${K}/board`, { board: slug }).then(
      (v) => {
        const titles = new Map<string, string>()
        for (const t of v.columns?.find((c) => c.name === 'blocked')?.tasks ?? []) {
          if (t.assignee && !titles.get(t.assignee)) titles.set(t.assignee, t.title ?? '')
        }
        blockedTitles.set(slug, titles)
        return titles
      },
      () => null
    )
    // Without /stats the board view is the only source: wait for it as before.
    const titles = who ? await Promise.race([view, wait(titleWaitMs)]) : await view
    const known = titles ?? blockedTitles.get(slug)
    for (const name of who ?? known?.keys() ?? []) out.set(name, known?.get(name) || undefined)
    return out
  }

  async function loadBots(): Promise<BotStatus[]> {
    const [{ profiles }, { boards }] = await Promise.all([
      http.get<{ profiles: Profile[] }>('/api/profiles'),
      http.get<{ boards: Board[] }>(`${K}/boards`)
    ])
    const working = new Map<string, { task?: string; at?: number }>()
    const stuck = new Map<string, string | undefined>()
    await Promise.all(
      boards.filter((b) => !b.archived).map(async ({ slug }) => {
        const [w, blocked] = await Promise.all([
          http.get<{ workers: Worker[] }>(`${K}/workers/active`, { board: slug }).catch(() => ({ workers: [] as Worker[] })),
          blockedOf(slug)
        ])
        for (const x of w.workers ?? []) {
          const name = x.profile ?? x.task_assignee
          if (!name) continue
          const at = Math.max(x.started_at ?? 0, x.last_heartbeat_at ?? 0) || undefined
          const prev = working.get(name)
          if (!prev || (at ?? 0) > (prev.at ?? 0)) working.set(name, { task: x.task_title, at })
        }
        for (const [name, title] of blocked) {
          if (!stuck.get(name)) stuck.set(name, title)
        }
      })
    )
    const out: BotStatus[] = ownProfiles(profiles).map((p) => {
      const base = { name: p.name, displayName: botLabel(p.name, p.display_name) }
      const w = working.get(p.name)
      if (w) return { ...base, state: 'working', task: w.task, lastActive: w.at }
      if (stuck.has(p.name)) return { ...base, state: 'stuck', task: stuck.get(p.name) }
      return { ...base, state: 'idle' }
    })
    // Array.prototype.sort is stable, so equal keys keep the profile order.
    return out.sort((a, b) => RANK[a.state] - RANK[b.state] || (b.lastActive ?? -1) - (a.lastActive ?? -1))
  }

  async function profiles(): Promise<BotName[]> {
    const { profiles } = await http.get<{ profiles: Profile[] }>('/api/profiles')
    return ownProfiles(profiles).map((p) => ({ name: p.name, displayName: botLabel(p.name, p.display_name) }))
  }

  /**
   * The newest conversations of the main agent. The engine still starting (session store not initialized) gives an
   * empty list, or with `strict` (a move's counters, where an empty list would be a false 0) an error; a store that
   * stays busy fails with "try again"; a damaged one with the repair message.
   */
  async function recentSessions(limit = 8, { strict = false }: { strict?: boolean } = {}): Promise<SessionRow[]> {
    type Row = { id: string; title: string | null; preview: string | null; last_active: number; source: string }
    const { value: r, state } = await readSessionList(
      () =>
        http.get<{ sessions: Row[] }>('/api/sessions', {
          profile: 'default',
          exclude_sources: 'cron,cron_output,kanban,subagent,oneshot',
          order: 'recent',
          archived: 'exclude',
          limit
        }),
      { sessions: [] as Row[] },
      storeRetry
    )
    if (state === 'busy' || (state === 'starting' && strict)) throw sessionListError(state)
    return r.sessions.map((s) => ({ id: s.id, title: s.title ? stripNotes(s.title, true) : s.title, preview: s.preview ? stripNotes(s.preview, true) : s.preview, lastActive: s.last_active, source: s.source }))
  }

  /** The owner's and the app's comments carry a reply-language line for the bot; it is stripped for display (TaskPanel, ItemDetail, discussion seed). */
  const taskDetail = async (board: string, taskId: string): Promise<TaskDetail> => {
    const d = await http.get<TaskDetail>(`${K}/tasks/${encodeURIComponent(taskId)}`, { board })
    if (!d || !Array.isArray(d.comments)) return d
    const owner = currentOwnerName()
    return {
      ...d,
      comments: d.comments.map((c) =>
        (c?.author === owner || c?.author === APP_NAMES.commentAuthor) && typeof c.body === 'string' ? { ...c, body: stripReplyLanguage(c.body) } : c
      )
    }
  }

  async function attachmentDataUrl(board: string, attachmentId: number): Promise<string> {
    if (!Number.isInteger(attachmentId)) throw new LocalizedError('home.invalidAttachment')
    const { contentType, data } = await http.getBinary(`${K}/attachments/${attachmentId}`, { board })
    const type = contentType.split(';')[0].trim().toLowerCase()
    if (!type.startsWith('image/')) throw new LocalizedError('home.imageOnlyAttachment')
    return `data:${type};base64,${data.toString('base64')}`
  }

  /** A tool's `image_path` preview: `/api/fs/read-data-url`, image data URLs only. */
  async function imageDataUrl(path: string, profile?: string): Promise<string> {
    if (typeof path !== 'string' || !IMAGE_EXT.test(path)) throw new LocalizedError('home.invalidImage')
    const r = await http.get<{ dataUrl?: string }>('/api/fs/read-data-url', { path, profile: profile || undefined })
    const url = typeof r?.dataUrl === 'string' ? r.dataUrl : ''
    if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(url)) throw new LocalizedError('home.imageOnly')
    return url
  }

  async function boards(): Promise<BoardInfo[]> {
    const r = await http.get<{
      boards?: { slug: string; name?: string | null; total?: number; counts?: Record<string, number>; archived?: boolean }[]
    }>(`${K}/boards`)
    return (r.boards ?? [])
      .filter((b) => !b.archived)
      .map((b) => ({
        slug: b.slug,
        name: b.name || b.slug,
        total: typeof b.total === 'number' ? b.total : Object.values(b.counts ?? {}).reduce((a, n) => a + n, 0)
      }))
  }

  /** Every slug in use, the archived boards' too. */
  async function boardSlugs(): Promise<string[]> {
    const r = await http.get<{ boards?: Board[] }>(`${K}/boards`, { include_archived: true })
    return (r.boards ?? []).map((b) => b.slug)
  }

  async function board(slug: string): Promise<BoardViewOut> {
    const r = await http.get<{
      columns?: { name: string; tasks?: (Partial<TaskCard> & { id: string; title?: string })[] }[]
    }>(`${K}/board`, { board: slug })
    return {
      columns: (r.columns ?? []).map((c) => ({
        name: c.name,
        tasks: (c.tasks ?? []).map((t) => ({
          id: t.id,
          title: t.title ?? t.id,
          assignee: t.assignee ?? null,
          status: t.status ?? c.name,
          comment_count: t.comment_count ?? 0,
          latest_summary: t.latest_summary ?? null,
          ...(typeof t.created_at === 'number' ? { created_at: t.created_at } : {}),
          ...(typeof t.started_at === 'number' ? { started_at: t.started_at } : {}),
          ...(typeof t.completed_at === 'number' ? { completed_at: t.completed_at } : {})
        }))
      }))
    }
  }

  /** Conversation id -> every id of its compression chain; refreshed at most every LINEAGE_TTL_MS (board changes refetch often). */
  const lineages = new Map<string, { at: number; ids: Promise<string[]> }>()
  const LINEAGE_TTL_MS = 30_000
  function lineageOf(sessionId: string, profile: string): Promise<string[]> {
    const key = `${profile}:${sessionId}`
    const hit = lineages.get(key)
    if (hit && Date.now() - hit.at < LINEAGE_TTL_MS) return hit.ids
    const ids = sessionLineage(http.get.bind(http), sessionId, profile).catch(() => [sessionId])
    lineages.set(key, { at: Date.now(), ids })
    return ids
  }

  /**
   * Kanban tasks (all non-archived boards) made in this conversation: `session_id` is any id of its
   * compression chain, since the engine continues a full-context chat under a new id (see session-lineage.ts).
   */
  async function sessionTasks(sessionId: string, profile = 'default'): Promise<SessionTask[]> {
    if (typeof sessionId !== 'string' || !sessionId) return []
    const [{ boards: list }, chain] = await Promise.all([
      http.get<{ boards?: Board[] }>(`${K}/boards`).then((r) => ({ boards: r.boards ?? [] })),
      lineageOf(sessionId, profile)
    ])
    const ids = new Set(chain)
    const out: SessionTask[] = []
    await Promise.all(
      list
        .filter((b) => !b.archived)
        .map(async ({ slug }) => {
          const v = await http
            .get<{ columns?: { name: string; tasks?: { id: string; title?: string; assignee?: string | null; priority?: number | null; status?: string; session_id?: string | null }[] }[] }>(
              `${K}/board`,
              { board: slug }
            )
            .catch(() => ({ columns: [] as never[] }))
          for (const c of v.columns ?? [])
            for (const t of c.tasks ?? [])
              if (t.session_id && ids.has(t.session_id))
                out.push({ id: t.id, board: slug, title: t.title ?? t.id, assignee: t.assignee ?? null, priority: typeof t.priority === 'number' ? t.priority : null, status: t.status ?? c.name })
        })
    )
    return out
  }

  const stuckTasks = (): Promise<StuckTask[]> => fetchStuckTasks(http)

  /** Releases a dead worker's claim on a running task (`POST /tasks/{id}/reclaim`). */
  async function reclaimTask(board: string, taskId: string): Promise<void> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    await http.send('POST', `${K}/tasks/${encodeURIComponent(taskId)}/reclaim`, { reason: `${IDENTITY.productName}: releasing a stuck run` }, { board })
  }

  /** Optional comment, then back to `ready` so the dispatcher picks it up again. */
  async function resumeTask(board: string, taskId: string, comment?: string): Promise<void> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    const path = `${K}/tasks/${encodeURIComponent(taskId)}`
    const body = (comment ?? '').trim()
    if (body) await http.send('POST', `${path}/comments`, { body: withReplyLanguage(body), author: APP_NAMES.commentAuthor }, { board })
    await http.send('PATCH', path, { status: 'ready' }, { board })
  }

  /** `PATCH /tasks/{id}`: status / title / body / assignee / priority. Returns the updated task. */
  async function updateTask(board: string, taskId: string, patch: TaskPatch): Promise<TaskInfo> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    const b = needId(board, 'board')
    const id = needId(taskId, 'id')
    const body: TaskPatch = {}
    if (patch?.status !== undefined) {
      if (patch.status === 'running') throw new LocalizedError('home.statusRunning')
      if (!STATUSES.includes(patch.status)) throw new LocalizedError('home.unknownStatus')
      body.status = patch.status
    }
    if (patch?.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim()) throw new LocalizedError('home.emptyTaskTitle')
      body.title = patch.title.trim()
    }
    if (patch?.body !== undefined) body.body = String(patch.body)
    if (patch?.assignee !== undefined) body.assignee = patch.assignee === null ? '' : String(patch.assignee)
    if (patch?.priority !== undefined) {
      if (!Number.isInteger(patch.priority)) throw new LocalizedError('home.invalidPriority')
      body.priority = patch.priority
    }
    if (Object.keys(body).length === 0) throw new LocalizedError('home.nothingToSave')
    try {
      const r = await http.send<{ task: TaskInfo }>('PATCH', `${K}/tasks/${encodeURIComponent(id)}`, body, { board: b })
      return r?.task
    } catch (e) {
      throw engineRefusal(e)
    }
  }

  /**
   * The owner's comment on a task, verbatim. `relay` (default) appends the reply-language line, since the assignee bot
   * acts on it; a caller that already wraps its text (the ask answer relay) passes false.
   */
  async function commentTask(board: string, taskId: string, text: string, relay = true): Promise<void> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    const b = needId(board, 'board')
    const id = needId(taskId, 'id')
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body) throw new LocalizedError('home.emptyComment')
    try {
      await http.send('POST', `${K}/tasks/${encodeURIComponent(id)}/comments`, { body: relay ? withReplyLanguage(body) : body, author: currentOwnerName() }, { board: b })
    } catch (e) {
      throw engineRefusal(e)
    }
  }

  /** 28: a new card (`POST /tasks`; Own decision shape, verified against the pinned engine in Task 11). */
  async function createTask(board: string, input: NewTask): Promise<{ id: string }> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    const b = needId(board, 'board')
    const title = typeof input?.title === 'string' ? input.title.trim() : ''
    if (!title) throw new LocalizedError('home.emptyTaskTitle')
    const body = { title, body: String(input.body ?? ''), ...(input.assignee ? { assignee: String(input.assignee) } : {}), status: input.status }
    let r: { id?: unknown; task?: { id?: unknown } } | undefined
    try {
      r = await http.send<{ id?: unknown; task?: { id?: unknown } }>('POST', `${K}/tasks`, body, { board: b })
    } catch (e) {
      throw engineRefusal(e)
    }
    const id = typeof r?.id === 'string' ? r.id : typeof r?.task?.id === 'string' ? r.task.id : ''
    if (!id) throw new LocalizedError('home.taskNotCreated')
    return { id }
  }

  /** A new kanban board. The caller picks a free slug (`boardSlugs`): the engine writes the name over a board that already has it. */
  async function createBoard(slug: string, name: string): Promise<string> {
    if (!http.send) throw new LocalizedError('common.unavailable')
    try {
      const r = await http.send<{ board?: { slug?: unknown } }>('POST', `${K}/boards`, { slug: needId(slug, 'board'), name })
      return typeof r?.board?.slug === 'string' && r.board.slug ? r.board.slug : slug
    } catch (e) {
      throw engineRefusal(e)
    }
  }

  async function assignees(board: string): Promise<string[]> {
    const r = await http.get<{ assignees?: { name?: unknown }[] }>(`${K}/assignees`, { board: needId(board, 'board') })
    return (r.assignees ?? []).map((a) => a?.name).filter((n): n is string => typeof n === 'string' && !!n)
  }

  return { updateTask, commentTask, createTask, createBoard, assignees, bots, profiles, recentSessions, taskDetail, attachmentDataUrl, imageDataUrl, boards, boardSlugs, board, sessionTasks, stuckTasks, reclaimTask, resumeTask }
}
