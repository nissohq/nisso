import type { PublishedApp } from '../../shared/apps'
import { SESSION_ID, type SessionListItem, type StoredRow } from '../../shared/chat'
import type { CronJob, CronRun } from '../../shared/cron'
import { hasError, isOutputDoc, isRunning, runFailed } from '../../shared/cron-status'
import type { TaskDetail } from '../../shared/home'
import { MAIN_BOT } from '../../shared/main-bot'
import { EngineHttpError } from '../engine-api/http'
import { stripNotes, stripProjectParts, type ItemRef, type Project, type ProjectItemKind, type ProjectSource } from '../../shared/projects'
import { SessionWalk } from '../session-lineage'
import type { ProjectProposals } from './proposals'
import type { ProjectsDeps, ProjectsService } from './service'
import type { ProjectStore } from './store'

export interface BotProjectsDeps extends Pick<ProjectsDeps, 'cron' | 'http' | 'apps'> {
  store: Pick<ProjectStore, 'list' | 'get' | 'linkState'>
  /** Neither `create` nor `decide` is here: a bot only proposes. */
  projects: Pick<ProjectsService, 'enabled' | 'projectContext' | 'sessionProject' | 'link' | 'made' | 'folderPath' | 'docPath' | 'items' | 'projectSessions' | 'projectSession' | 'projectJob' | 'projectOfTask'>
  proposals: Pick<ProjectProposals, 'propose'>
  home: Pick<ProjectsDeps['home'], 'boards' | 'board'>
  chat: Pick<ProjectsDeps['chat'], 'sessionById'>
  /** The admin cron's `cronRuns`. */
  runs: (jobId: string, limit: number, profile: string) => Promise<CronRun[]>
  /** `home.taskDetail`. */
  taskDetail: (board: string, id: string) => Promise<TaskDetail>
}

export interface BotProposal {
  name: string
  description: string
  withConversation: boolean
  documents: string[]
  /** `<board>/<id>`, or the id alone. */
  tasks: string[]
}

export interface BotProjectRow {
  id: string
  name: string
  description: string
  folder: string | null
  board: string | null
}

export type OverviewKind = 'conversations' | 'documents' | 'tasks' | 'jobs' | 'apps'

export interface BotProjectOverview {
  project: BotProjectRow
  conversations: { key: string; title: string | null; bot: string; last_active: string | null }[]
  documents: { path: string; changed: string | null }[]
  tasks: { key: string; title: string; column: string; assignee: string | null }[]
  jobs: { key: string; name: string; bot: string; schedule: string; next_run: string | null; last_run: string | null; last_status: 'running' | 'failed' | 'ok' | null }[]
  apps: { key: string; name: string }[]
  /** How many of a kind were left out; absent: none. */
  more: Partial<Record<OverviewKind, number>>
  /** Sources whose list may be short or empty because they could not be read. */
  could_not_read: OverviewKind[]
}

export interface BotSearchHit {
  key: string
  title: string | null
  bot: string
  snippet: string | null
}

export interface BotMessage {
  id: number
  role: 'user' | 'assistant'
  at: string | null
  text: string
}

export interface BotJobRuns {
  key: string
  name: string
  /**
   * `status`: the engine's outcome where it tells one (`failed` also for cancelled or missed), else running or ended.
   * `output`: the last thing that the bot said in the run, else the engine's preview of it.
   */
  runs: { id: string; started: string | null; ended: string | null; active: boolean; status: RunStatus; output: string | null }[]
}

export type RunStatus = 'running' | 'failed' | 'ok' | 'ended'

export interface BotTask {
  key: string
  title: string
  body: string | null
  column: string
  assignee: string | null
  /** The latest ones, oldest first. */
  comments: { author: string | null; at: string | null; text: string }[]
}

/** Some messages of a conversation, oldest first. `earlier`: there are older ones (`before` the first one). */
export interface BotMessageWindow {
  messages: BotMessage[]
  earlier: boolean
}

/** `before`: the messages before that message id; `around`: those around it. Neither: the latest ones. */
export interface WindowOptions {
  before?: number
  around?: number
}

/** A row of `/api/sessions/search`. */
interface SearchRow {
  id?: unknown
  session_id?: unknown
  title?: unknown
  snippet?: unknown
  preview?: unknown
  _lineage_ids?: unknown
  _lineage_root_id?: unknown
  lineage_root?: unknown
}

/** Items of each kind in an overview. */
const OVERVIEW_MAX = 30
/** Hits of a search; rows asked of each bot's search. */
const SEARCH_MAX = 10
const SEARCH_LIMIT = 100
/** Messages in a window, as the engine is asked for them, and the characters of each that are shown. */
const WINDOW = 20
const MESSAGE_MAX = 1500
/** Pages of the engine read back to fill a window that tool calls thinned out. */
const FILL_PAGES = 10
/** Pages read back from a run's newest end for its last answer: a run is mostly tool rows, so it is not read to its start. */
const OUTPUT_PAGES = 2
/** Looking for the message of `before` or `around`: pages of this many rows (the engine's most), and of them at most. */
const SCAN_PAGE = 500
const SCAN_PAGES = 20
/** Runs of a job, and the characters of each one's output. */
const RUNS = 5
const OUTPUT_MAX = 3000
/** Characters of a task's body. */
const BODY_MAX = 4000
/** The latest comments of a task; each is cut as a message is. */
const COMMENTS = 20
const KIND_OF: Record<ProjectSource, OverviewKind> = { sessions: 'conversations', docs: 'documents', tasks: 'tasks', jobs: 'jobs', apps: 'apps' }

/** Engine times are unix seconds or ISO text, the documents' unix ms (`toMs` 1). Shown to the bot as ISO text. */
const isoTime = (v: number | string | null | undefined, toMs: 1 | 1000 = 1000): string | null => {
  if (typeof v === 'string') return v || null
  return typeof v === 'number' && Number.isFinite(v) ? new Date(v * toMs).toISOString() : null
}

/** The engine writes a run's outcome at the head of its title ("FAILED · …", "COMPLETED · …"), as the cron page reads it. */
const runStatus = (r: CronRun): RunStatus => {
  const title = String(r.title ?? '')
  if (r.is_active === true || /^\s*RUNNING\b/i.test(title)) return 'running'
  if (runFailed(r)) return 'failed'
  return /^\s*COMPLETED\b/i.test(title) ? 'ok' : 'ended'
}

const jobStatus = (j: CronJob): BotProjectOverview['jobs'][number]['last_status'] => {
  if (isRunning(j)) return 'running'
  if (hasError(j)) return 'failed'
  return j.last_run_at ? 'ok' : null
}

const cut = (t: string, max = MESSAGE_MAX): string => (t.length > max ? `${t.slice(0, max - 1)}…` : t)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** A message's text: of one with parts, the text ones; a picture is only named. */
function contentText(v: unknown): string {
  if (!Array.isArray(v)) return str(v) ?? ''
  return v
    .map((x) => {
      const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : null
      return str(x) ?? (o && typeof o.text === 'string' && /text/.test(String(o.type ?? 'text')) ? o.text : '[image]')
    })
    .join('\n')
}

/** What the owner reads of a row: the user's and the bot's words. Tool calls, their output and reasoning are left out. */
function shownMessage(r: StoredRow, max = MESSAGE_MAX): BotMessage[] {
  if ((r.role !== 'user' && r.role !== 'assistant') || r.display_kind === 'hidden') return []
  const body = r.display_content ?? r.content
  const text = (r.role === 'user' ? stripNotes(contentText(stripProjectParts(body))) : contentText(body)).trim()
  return text ? [{ id: Number(r.id), role: r.role, at: isoTime(r.timestamp), text: cut(text, max) }] : []
}

/** Every id of a search row's conversation (it rotates its id when it is compressed). */
function rowIds(x: SearchRow): string[] {
  const ids = [x.id, x.session_id, x.lineage_root, x._lineage_root_id, ...(Array.isArray(x._lineage_ids) ? x._lineage_ids : [])]
  return ids.flatMap((v) => (typeof v === 'string' && v ? [v] : []))
}

/** `<a>/<b>` of a key; empty strings when it has no such parts. */
function splitKey(key: unknown): [string, string] {
  const i = typeof key === 'string' ? key.indexOf('/') : -1
  return i > 0 ? [(key as string).slice(0, i), (key as string).slice(i + 1)] : ['', '']
}

const idsOf = (s: SessionListItem): string[] => [s.id, ...(s.lineage ?? [])]

/** Told to the bot, which can correct it: always English. */
const refuse = (m: string): never => {
  throw new Error(m)
}

/**
 * What a bot's tools can do with the projects. `profile` is the one of the MCP url and `session` the conversation's id
 * that the engine stamped on the call, so both are always taken together: an id is only ever one of this bot. `named` is
 * the project that the engine's plugin found for the call: only it knows that of a scheduled run or of a task's worker.
 * Without that plugin (`projectContext`) nobody stamps the calls, so both are what the model wrote, and are not believed.
 */
export class BotProjects {
  constructor(private readonly d: BotProjectsDeps) {}

  enabled(): boolean {
    return this.d.projects.enabled()
  }

  projectContext(): boolean {
    return this.d.projects.projectContext()
  }

  async list(profile: string, session: string | null, named: string | null = null): Promise<{ projects: BotProjectRow[]; this_conversation: string | null }> {
    const here = await this.projectOf(profile, session, named)
    const projects = await Promise.all(
      this.d.store.list().map(async (p) => ({ id: p.id, name: p.name, description: p.description, folder: await this.d.projects.folderPath(p.id).catch(() => null), board: p.board }))
    )
    return { projects, this_conversation: here?.id ?? null }
  }

  async propose(profile: string, session: string | null, input: BotProposal): Promise<{ id: string }> {
    const conversation = await this.conversation(profile, session)
    // Without the plugin the proposal is made without its conversation, which the bot cannot be told to leave out.
    const withConversation = input.withConversation && this.projectContext()
    if (withConversation && !conversation) return refuse(NO_CONVERSATION)
    const tasks = await this.findTasks(input.tasks)
    const docs = await Promise.all(input.documents.map((p) => this.d.projects.docPath(p)))
    const items: ItemRef[] = [...(withConversation ? [{ kind: 'session' as const, key: `${profile}/${conversation}` }] : []), ...tasks.map((t) => t.ref)]
    const titles = Object.fromEntries(tasks.filter((t) => t.title).map((t) => [t.ref.key, t.title]))
    const { id } = this.d.proposals.propose({ profile, session: conversation, name: input.name, description: input.description, items, docs: [...new Set(docs)], ...(Object.keys(titles).length ? { titles } : {}) })
    return { id }
  }

  async add(profile: string, session: string | null, projectId: string, kind: ProjectItemKind, key: string | undefined): Promise<{ project: string }> {
    const project = this.d.store.get(projectId)
    if (!project || project.archived) return refuse('There is no such project. Use an id from list_projects.')
    await this.d.projects.link(await this.ownItem(profile, session, kind, key), project.id)
    return { project: project.name }
  }

  /**
   * The project that a read tool is about: `project` is an id or the exact name. Without it, this conversation's project,
   * but only when the engine tells it; nothing is guessed from what the model wrote.
   */
  async target(profile: string, session: string | null, named: string | null, project?: string): Promise<Project> {
    const want = project?.trim()
    if (!want) return (this.projectContext() && (await this.projectOf(profile, session, named))) || refuse(NAME_IT)
    const name = want.toLowerCase()
    const p = this.d.store.get(want) ?? this.d.store.list().find((x) => x.name.trim().toLowerCase() === name)
    return p && !p.archived ? p : refuse(NO_SUCH_PROJECT)
  }

  /** What the project holds, each kind cut to `OVERVIEW_MAX`, with the keys that the other read tools take. */
  async overview(profile: string, session: string | null, named: string | null, project?: string): Promise<BotProjectOverview> {
    const p = await this.target(profile, session, named, project)
    const [items, folder] = await Promise.all([this.d.projects.items(p.id), this.d.projects.folderPath(p.id).catch(() => null)])
    const more: BotProjectOverview['more'] = {}
    const cap = <T>(kind: OverviewKind, rows: T[]): T[] => {
      if (rows.length > OVERVIEW_MAX) more[kind] = rows.length - OVERVIEW_MAX
      return rows.slice(0, OVERVIEW_MAX)
    }
    const documents = await Promise.all(cap('documents', items.docs).map(async (e) => ({ path: await this.d.projects.docPath(e.path), changed: isoTime(e.mtime, 1) })))
    return {
      project: { id: p.id, name: p.name, description: p.description, folder, board: p.board },
      conversations: cap('conversations', items.sessions).map((s) => ({ key: `${s.profile}/${s.id}`, title: s.title, bot: s.profile, last_active: isoTime(s.lastActive) })),
      documents,
      tasks: cap('tasks', items.tasks).map((t) => ({ key: `${t.board}/${t.id}`, title: t.title, column: t.status, assignee: t.assignee })),
      jobs: cap('jobs', items.jobs).map((j) => {
        const bot = j.profile || MAIN_BOT
        return { key: `${bot}/${j.id}`, name: j.name, bot, schedule: j.schedule_display, next_run: isoTime(j.next_run_at), last_run: isoTime(j.last_run_at), last_status: jobStatus(j) }
      }),
      apps: cap('apps', items.apps).map((a) => ({ key: a.slug, name: a.title })),
      more,
      could_not_read: items.failed.map((f) => KIND_OF[f])
    }
  }

  /** The engine's full-text search, by each bot that has a conversation in the project; only those conversations are kept. */
  async search(profile: string, session: string | null, named: string | null, query: string, project?: string): Promise<{ hits: BotSearchHit[]; could_not_read: string[] }> {
    const q = typeof query === 'string' ? query.trim() : ''
    if (!q) return refuse('Give a search text (query).')
    const p = await this.target(profile, session, named, project)
    const sessions = await this.d.projects.projectSessions(p.id).catch(() => ({ rows: [] as SessionListItem[], failed: true }))
    const bots = [...new Set(sessions.rows.map((s) => s.profile))]
    const read = await Promise.all(
      bots.map(async (bot) => {
        try {
          const r = await this.d.http.get<{ results?: SearchRow[] } | null>('/api/sessions/search', { q, profile: bot, limit: SEARCH_LIMIT })
          return { bot, rows: Array.isArray(r?.results) ? r.results : [] }
        } catch {
          return { bot, rows: null }
        }
      })
    )
    const found = new Map<string, { hit: BotSearchHit; at: number }>()
    for (const { bot, rows } of read) {
      const mine = sessions.rows.filter((s) => s.profile === bot)
      for (const x of rows ?? []) {
        const ids = rowIds(x)
        const s = mine.find((c) => idsOf(c).some((id) => ids.includes(id)))
        const key = s && `${bot}/${s.id}`
        if (!s || !key || found.has(key)) continue
        const snippet = str(x.snippet) ?? str(x.preview)
        found.set(key, { hit: { key, title: s.title ?? null, bot, snippet: snippet === null ? null : cut(stripNotes(snippet, true)) }, at: s.lastActive ?? 0 })
      }
    }
    const hits = [...found.values()].sort((a, b) => b.at - a.at).slice(0, SEARCH_MAX).map((h) => h.hit)
    const could_not_read = [...(sessions.failed ? ['conversations'] : []), ...read.filter((r) => !r.rows).map((r) => r.bot)]
    return { hits, could_not_read }
  }

  /** Some messages of one of the project's conversations: `key` is `<bot>/<id>`, the id or an older one of it. */
  async readConversation(profile: string, session: string | null, named: string | null, key: string, o: WindowOptions, project?: string): Promise<BotMessageWindow & { key: string; title: string | null; bot: string }> {
    if (o.before !== undefined && o.around !== undefined) return refuse('Give before or around, not both.')
    const p = await this.target(profile, session, named, project)
    const [bot, id] = splitKey(key)
    const s = id ? await this.d.projects.projectSession(p.id, bot, id).catch(() => refuse('The project\'s conversations cannot be read now. Try again later.')) : null
    if (!s) return refuse(notIn(p))
    return { key: `${s.profile}/${s.id}`, title: s.title ?? null, bot: s.profile, ...(await this.messageWindow(s.profile, s.id, o)) }
  }

  /** The latest runs of one of the project's jobs (`<bot>/<job id>`), each with its output. */
  async jobRuns(profile: string, session: string | null, named: string | null, key: string, project?: string): Promise<BotJobRuns> {
    const p = await this.target(profile, session, named, project)
    const [bot, id] = splitKey(key)
    const j = id ? await this.d.projects.projectJob(p.id, bot, id).catch(() => refuse('The project\'s jobs cannot be read now. Try again later.')) : null
    if (!j) return refuse(notIn(p))
    let runs: CronRun[]
    try {
      runs = (await this.d.runs(j.id, RUNS, bot)).slice(0, RUNS)
    } catch {
      return refuse('The runs of that job cannot be read now. Try again later.')
    }
    return {
      key: `${bot}/${j.id}`,
      name: j.name,
      runs: await Promise.all(
        runs.map(async (r) => ({ id: r.id, started: isoTime(r.started_at), ended: isoTime(r.ended_at), active: r.is_active === true, status: runStatus(r), output: await this.runOutput(bot, r) }))
      )
    }
  }

  /** One of the project's tasks (`<board>/<id>`), with its latest comments. */
  async task(profile: string, session: string | null, named: string | null, key: string, project?: string): Promise<BotTask> {
    const p = await this.target(profile, session, named, project)
    const [board, id] = splitKey(key)
    // As on the project page: the task's own link, else its board's project; one in the archived column is in none.
    if (!id || this.d.projects.projectOfTask(board, id) !== p.id) return refuse(notIn(p))
    let d: TaskDetail
    try {
      d = await this.d.taskDetail(board, id)
    } catch (e) {
      return refuse(e instanceof EngineHttpError && e.status === 404 ? notIn(p) : 'That task cannot be read now. Try again later.')
    }
    const t = d?.task
    if (!t || t.status === 'archived') return refuse(notIn(p))
    const comments = [...(Array.isArray(d?.comments) ? d.comments : [])].sort((a, b) => (Number(a.created_at) || 0) - (Number(b.created_at) || 0) || Number(a.id) - Number(b.id)).slice(-COMMENTS)
    return {
      key: `${board}/${id}`,
      title: t.title,
      body: t.body ? cut(t.body, BODY_MAX) : null,
      column: t.status,
      assignee: t.assignee ?? null,
      comments: comments.map((c) => ({ author: c.author ?? null, at: isoTime(c.created_at), text: cut(String(c.body ?? '')) }))
    }
  }

  /** Where a relative path of this conversation leads: its project's folder; null when it is in none. */
  async folder(profile: string, session: string | null, named: string | null = null): Promise<string | null> {
    const p = await this.projectOf(profile, session, named)
    return p && this.d.projects.folderPath(p.id)
  }

  /** A new app belongs to the project it was made in. Not a new version of one: the owner may have taken that out. */
  async appMade(profile: string, session: string | null, app: { slug: string; version: number }, named: string | null = null): Promise<void> {
    const ref: ItemRef = { kind: 'app', key: app.slug }
    if (app.version !== 1 || this.d.store.linkState(ref) !== undefined) return
    const p = await this.projectOf(profile, session, named)
    if (p) this.d.projects.made(ref, p.id)
  }

  // ---- internals ----

  /**
   * A window of a conversation's messages. The engine pages only by offset from the newest row, so the message of
   * `before` or `around` is first looked for. Tool rows are left out, so the window is filled from further back.
   */
  private async messageWindow(bot: string, id: string, o: WindowOptions): Promise<BotMessageWindow> {
    const anchor = o.before ?? o.around
    if (anchor === undefined) return this.backFrom(bot, id, 0, WINDOW)
    if (!Number.isSafeInteger(anchor) || anchor < 1) return refuse('before and around take the id of a message.')
    const newer = await this.newerThan(bot, id, anchor)
    if (o.before !== undefined) return this.backFrom(bot, id, newer + 1, WINDOW)
    // Around: the message and those before it, then those after it, about half each.
    const after = newer ? (await this.rows(bot, id, Math.max(0, newer - WINDOW), Math.min(WINDOW, newer))).flatMap(shownMessage) : []
    const older = await this.backFrom(bot, id, newer, WINDOW - Math.min(after.length, WINDOW / 2))
    return { messages: [...older.messages, ...after.slice(0, WINDOW - older.messages.length)], earlier: older.earlier }
  }

  /** Up to `want` messages (of those that `keep` takes), the newest `offset` rows left out; at most `pages` pages are read. */
  private async backFrom(bot: string, id: string, offset: number, want: number, o: { max?: number; pages?: number; keep?: (m: BotMessage) => boolean } = {}): Promise<BotMessageWindow> {
    const { max = MESSAGE_MAX, pages = FILL_PAGES, keep = () => true } = o
    const shown: BotMessage[] = []
    let more = true
    for (let page = 0; page < pages && more && shown.length < want; page++) {
      const rows = await this.rows(bot, id, offset + page * WINDOW, WINDOW)
      // Like the chat's own paging: a full page may have more behind it.
      more = rows.length === WINDOW
      shown.unshift(...rows.flatMap((r) => shownMessage(r, max)).filter(keep))
    }
    return { messages: shown.slice(-want), earlier: more || shown.length > want }
  }

  /** The last thing that the bot said in a run (its conversation), else the engine's preview; never more than `OUTPUT_MAX`. */
  private async runOutput(bot: string, r: CronRun): Promise<string | null> {
    const said = isOutputDoc(r)
      ? undefined
      : await this.backFrom(bot, r.id, 0, 1, { max: OUTPUT_MAX, pages: OUTPUT_PAGES, keep: (m) => m.role === 'assistant' }).then(
          (w) => w.messages.at(-1)?.text,
          () => undefined
        )
    const preview = typeof r.preview === 'string' && r.preview.trim() ? cut(r.preview.trim(), OUTPUT_MAX) : null
    return said ?? preview
  }

  /** How many rows are newer than the message `anchor`. */
  private async newerThan(bot: string, id: string, anchor: number): Promise<number> {
    for (let page = 0; page < SCAN_PAGES; page++) {
      const rows = await this.rows(bot, id, page * SCAN_PAGE, SCAN_PAGE)
      const i = rows.findIndex((r) => Number(r.id) === anchor)
      if (i >= 0) return page * SCAN_PAGE + rows.length - 1 - i
      if (rows.length < SCAN_PAGE || Number(rows[0].id) < anchor) break
    }
    return refuse(`There is no message ${anchor} in that conversation. Use an id that read_project_conversation gave.`)
  }

  /** One page of `order: 'latest'`, oldest first. A read that fails is said, never shown as an empty conversation. */
  private async rows(bot: string, id: string, offset: number, limit: number): Promise<StoredRow[]> {
    let r: { messages?: StoredRow[] } | null
    try {
      r = await this.d.http.get<{ messages?: StoredRow[] } | null>(`/api/sessions/${encodeURIComponent(id)}/messages`, {
        profile: bot,
        order: 'latest',
        limit,
        ...(offset ? { offset } : {}),
        include_compacted: false,
        inline_images: false
      })
    } catch {
      return refuse('That conversation cannot be read now. Try again later.')
    }
    return Array.isArray(r?.messages) ? [...r.messages].sort((a, b) => Number(a?.id) - Number(b?.id)) : []
  }

  /** As for the bot's context, an archived project is none. What the app knows of the conversation goes before `named`. */
  private async projectOf(profile: string, session: string | null, named: string | null): Promise<Project | null> {
    const id = await this.conversation(profile, session)
    const found = (id && (await this.d.projects.sessionProject(profile, id))) || (this.enabled() && this.projectContext() ? named : null)
    const p = found ? this.d.store.get(found) : null
    return p && !p.archived ? p : null
  }

  /** The conversation that the owner sees: a sub-agent works in one of its own. */
  private async conversation(profile: string, session: string | null): Promise<string | null> {
    if (!session || !SESSION_ID.test(session) || !this.projectContext()) return null
    return new SessionWalk((path, query) => this.d.http.get(path, query), profile).visible(session).catch(() => session)
  }

  private async ownItem(profile: string, session: string | null, kind: ProjectItemKind, key: string | undefined): Promise<ItemRef> {
    if (kind === 'session' && !key) return { kind, key: `${profile}/${(await this.conversation(profile, session)) ?? refuse(NO_CONVERSATION)}` }
    if (!key) return refuse(`Give the id of the ${kind} in key.`)
    if (kind === 'task') return (await this.findTasks([key]))[0].ref
    if (kind === 'app') {
      const mine = (a: PublishedApp): boolean => a.slug === key && a.profile === profile
      return this.d.apps()?.store.list().some(mine) ? { kind, key } : refuse('You have no such app. Use a slug from list_apps.')
    }
    // `<profile>/<id>` as the app writes it is also understood, but never with another bot's name.
    const id = key.startsWith(`${profile}/`) ? key.slice(profile.length + 1) : key
    const found = SESSION_ID.test(id) && (kind === 'job' ? await this.hasJob(profile, id) : await this.hasSession(profile, id))
    return found ? { kind, key: `${profile}/${id}` } : refuse(`You have no such ${kind === 'job' ? 'job' : 'conversation'}. You can only add your own.`)
  }

  private async hasJob(profile: string, id: string): Promise<boolean> {
    return (await this.d.cron.cronJobs(profile)).some((j) => j.id === id && (j.profile || MAIN_BOT) === profile)
  }

  private async hasSession(profile: string, id: string): Promise<boolean> {
    return (await this.d.chat.sessionById(id, profile))?.profile === profile
  }

  /** The bot's own kanban tools show a task's id without its board. */
  private async findTasks(wanted: string[]): Promise<{ ref: ItemRef; title: string }[]> {
    if (!wanted.length) return []
    const parts = wanted.map((w) => {
      const i = w.indexOf('/')
      return { w, board: i < 0 ? null : w.slice(0, i), id: w.slice(i + 1) }
    })
    const on = new Map<string, Map<string, string>>()
    try {
      const all = (await this.d.home.boards()).map((b) => b.slug)
      const needed = parts.some((p) => p.board === null) ? all : all.filter((b) => parts.some((p) => p.board === b))
      await Promise.all(needed.map(async (b) => on.set(b, new Map((await this.d.home.board(b)).columns.flatMap((c) => c.tasks.map((t) => [t.id, t.title] as const))))))
    } catch {
      return refuse('The task boards cannot be read now. Try again later, or leave the tasks out.')
    }
    const refs = parts.map(({ w, board, id }): { ref: ItemRef; title: string } => {
      const hits = [...on].filter(([b, ids]) => (board === null || b === board) && ids.has(id)).map(([b]) => b)
      if (!hits.length) return refuse(`There is no task "${w}". Give its id, or <board>/<id>.`)
      if (hits.length > 1) return refuse(`The task "${w}" is on several boards (${hits.join(', ')}). Give it as <board>/<id>.`)
      return { ref: { kind: 'task', key: `${hits[0]}/${id}` }, title: on.get(hits[0])?.get(id) ?? '' }
    })
    return refs.filter((r, i) => refs.findIndex((o) => o.ref.key === r.ref.key) === i)
  }
}

const notIn = (p: Project): string => `That is not in the project "${p.name}".`
const NAME_IT = 'Name the project (project): an id or name from list_projects.'
const NO_SUCH_PROJECT = 'There is no such project. Use an id or name from list_projects.'
const NO_CONVERSATION = 'It is not known which conversation this is: this installation is too old to tell. Leave the conversation out; everything else works.'
