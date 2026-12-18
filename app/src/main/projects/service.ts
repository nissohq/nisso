import { EventEmitter } from 'node:events'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { parseAppUrl, APP_PROTOCOL, type PublishedApp, type PublishedAppView } from '../../shared/apps'
import { SESSION_ID, type SessionListItem, type SessionsPage, type SessionsQuery } from '../../shared/chat'
import type { CronJob } from '../../shared/cron'
import type { DocEntry, DocListing } from '../../shared/docs'
import { BOT_NAME } from '../../shared/bots'
import type { BoardInfo, BoardView, BotName } from '../../shared/home'
import { LocalizedError } from '../../shared/i18n/errors'
import { countsTowardBadge, type InboxItem } from '../../shared/inbox'
import { MAIN_BOT } from '../../shared/main-bot'
import { isMoreThan, PROJECT_LIMITS, projectSlug } from '../../shared/projects'
import type { DocNow, FolderState, ItemRef, LeftItem, Project, ProjectInput, ProjectItems, ProjectPatch, ProjectProposal, ProjectSource, ProjectsState, ProjectTaskInput, ProjectView, TaskRow } from '../../shared/projects'
import { SHARE_PROFILE } from '../../shared/sharing'
import { chatError } from '../chat/service'
import { EngineHttpError } from '../engine-api/http'
import { tMain } from '../i18n'
import { createRootGuard, inside, realish } from '../docs/guard'
import type { SessionGet } from '../session-lineage'
import { Conversations } from './conversations'
import { DocReader, readFolder } from './doc-reader'
import { drainProjectEvents, keepProjectEvents, writeProjectIndex, type ProjectEvent } from './index-file'
import { sameName, storedName, type ProjectStore } from './store'

export interface ProjectsDeps {
  store: ProjectStore
  home: {
    profiles(): Promise<BotName[]>
    boards(): Promise<BoardInfo[]>
    boardSlugs(): Promise<string[]>
    board(slug: string): Promise<BoardView>
    createBoard(slug: string, name: string): Promise<string>
    createTask(board: string, input: ProjectTaskInput & { status: 'ready' }): Promise<{ id: string }>
  }
  cron: { cronJobs(profile?: string): Promise<CronJob[]> }
  chat: {
    sessionsPage(query: SessionsQuery): Promise<SessionsPage>
    /** Null for an archived one too, unless it is asked for. */
    sessionById(id: string, profile: string, o?: { archived?: boolean }): Promise<(SessionListItem & { wentOn?: true }) | null>
  }
  /** The engine's session rows, which say what ids are one conversation. */
  http: { get: SessionGet }
  inbox: { items(): InboxItem[] }
  /** Null where there are none (the VPS). */
  apps: () => { views(): Promise<PublishedAppView[]>; store: { list(): PublishedApp[] } } | null
  docs: {
    /** The first documents folder of the owner; null when there is none. */
    root: () => string | null
    /** The rows of the documents page. */
    list(dir: string): Promise<DocListing>
    /** Names and times only, for the counts. */
    names(dir: string): Promise<DocListing>
    /** Moves documents into a folder, as the documents page does; absent where there are no documents to work on (the VPS). */
    move?(paths: string[], dir: string): Promise<string[]>
    /** The user's home folder, and folders that are never a project's: what the documents guard refuses. */
    home: string
    sensitive?: () => readonly string[]
  }
  /** The root home of the app's own engine, where its bots read of the projects; null for an engine that is not the app's. */
  engineHome?: () => string | null
  /** Every project has a board then, so that the cards of what the bots work on get there; absent: false. */
  kanban?: () => boolean
  /** `ProjectsState.projectContext`; absent: false. */
  projectContext?: () => boolean
}

/** Linked conversations that are not on their bot's newest page are read one by one, this many at a time. */
const READS_AT_ONCE = 4
/**
 * The counts take such a conversation from memory for this long: it is old, deleted or archived, so it hardly changes.
 * Longer than the windows' poll (a minute), or every poll would read them all again.
 */
const OLD_SESSION_TTL_MS = 10 * 60_000
/** No more of them are remembered; the oldest go first. */
const OLD_SESSIONS_KEPT = 500
/** A list waits no longer than this for where its conversations come from; what is read is remembered for the next time. */
const PLACE_MS = 1_500
const BOARD = /^[a-z0-9][a-z0-9_-]{0,63}$/

const keyOf = (profile: string | null | undefined, id: string): string => `${profile || MAIN_BOT}/${id}`
const taskKey = (board: string, id: string): string => `${board}/${id}`
const split = (key: string): [string, string] => {
  const i = key.indexOf('/')
  return i < 0 ? ['', key] : [key.slice(0, i), key.slice(i + 1)]
}

/**
 * A 404 body that is about the conversation itself: the dashboard's {"detail":"Session not found"} or the gateway's
 * code session_not_found. A bot the engine does not know answers with other words, so that one is not matched.
 */
function saysSessionNotFound(body: string): boolean {
  try {
    const v = JSON.parse(body) as { detail?: unknown; error?: { code?: unknown } } | null
    return v?.detail === 'Session not found' || v?.error?.code === 'session_not_found'
  } catch {
    return false
  }
}

/** Engine times are unix seconds or ISO text; the app's project times are unix ms. */
function ms(v: number | string | null | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v * 1000 : 0
  return (v && Date.parse(v)) || 0
}

const LEFT_KINDS: readonly LeftItem['kind'][] = ['session', 'job', 'app', 'task', 'doc']

function validRef(ref: ItemRef): boolean {
  const { kind, key } = ref ?? {}
  if (typeof key !== 'string') return false
  if (kind === 'app') return parseAppUrl(`${APP_PROTOCOL}://apps/${key}`)?.slug === key
  const [owner, id] = split(key)
  if (!SESSION_ID.test(id)) return false
  if (kind === 'task') return BOARD.test(owner)
  // A guest's bot has no projects.
  return (kind === 'session' || kind === 'job') && BOT_NAME.test(owner) && !SHARE_PROFILE.test(owner)
}

/**
 * What the screens, the phone and the bots' tools know of projects: the stored list joined with the conversations,
 * documents, tasks, jobs and apps of their own services. It never deletes any of those.
 */
export class ProjectsService extends EventEmitter {
  /** Boards are made one after another, so that two projects never pick the same slug. */
  private boardQueue: Promise<unknown> = Promise.resolve()
  /** Projects whose board was seen here since the start (`<project>/<board>`). */
  private readonly boarded = new Set<string>()
  /** Conversations are moved one after another: the ids of each are read first, and the last move must win. */
  private moveQueue: Promise<unknown> = Promise.resolve()
  /** Two windows may ask for the import of the old folders at once. */
  private folderQueue: Promise<unknown> = Promise.resolve()
  /** One reader of the bots' notes at a time; a second one waits until the first has written the links. */
  private engineQueue: Promise<void> = Promise.resolve()
  /** Conversations deleted since the start: what was read before that must not link them again. */
  private readonly deleted = new Set<string>()
  private readonly oldSessions = new Map<string, { at: number; row: SessionListItem | null }>()
  private readonly docReader = new DocReader((path, onProgress) => this.readDoc(path, onProgress), () => this.emit('changed'))
  private readonly conversations: Conversations

  constructor(private readonly d: ProjectsDeps) {
    super()
    this.conversations = new Conversations((path, query) => d.http.get(path, query), (key) => d.store.linkState({ kind: 'session', key }))
    d.store.on('changed', () => {
      this.writeIndex()
      void this.ensureBoards()
      this.emit('changed')
    })
  }

  enabled(): boolean {
    return this.d.store.enabled()
  }

  /** The bots are told the project of their conversation (`ProjectsState.projectContext`). */
  projectContext(): boolean {
    try {
      return this.d.projectContext?.() ?? false
    } catch {
      return false
    }
  }

  async setEnabled(on: boolean): Promise<void> {
    this.d.store.setEnabled(on)
  }

  // ---- the engine ----

  /**
   * Brings the index of the bots up to date (the documents folder and the engine's home can change without a change of
   * the projects), and puts the jobs that bots made into the projects they were made in. Never fails.
   */
  syncEngine(): Promise<void> {
    this.engineQueue = this.engineQueue.then(async () => {
      this.writeIndex()
      const home = this.d.engineHome?.()
      if (!home || !this.enabled()) return
      void this.ensureBoards()
      await this.linkNewJobs(home)
    }).catch((e) => console.error('[projects] the jobs of the bots could not be read', e instanceof Error ? e.message : e))
    return this.engineQueue
  }

  /** What cannot be linked now, as the engine does not answer or the projects cannot be saved, waits for the next time. */
  private async linkNewJobs(home: string): Promise<void> {
    const events = drainProjectEvents(home)
    // These at once: nothing has to be asked for them.
    const waiting = this.linkJobs(events.filter((e) => e.project !== undefined))
    const open = events.filter((e) => e.project === undefined && this.isNewJob(e))
    const found: ProjectEvent[] = []
    for (const [i, e] of open.entries()) {
      try {
        const project = await this.findSessionProject(e.profile, e.session)
        if (project) found.push({ ...e, project })
        // Switched off meanwhile: that is no answer.
        else if (!this.enabled()) waiting.push(e)
      } catch {
        // The others are not asked now, and come first the next time, should only this one fail.
        waiting.push(...open.slice(i + 1), e)
        break
      }
    }
    waiting.push(...this.linkJobs(found))
    keepProjectEvents(home, waiting)
  }

  /** Not when the owner has put it somewhere meanwhile. */
  private isNewJob(e: ProjectEvent): boolean {
    const ref: ItemRef = { kind: 'job', key: keyOf(e.profile, e.job) }
    return validRef(ref) && this.d.store.linkState(ref) === undefined
  }

  /** As one change. Gives back what could not be saved. */
  private linkJobs(events: ProjectEvent[]): ProjectEvent[] {
    const active = new Set(this.d.store.list().map((p) => p.id))
    const wanted = events.filter((e) => active.has(e.project!) && this.isNewJob(e))
    try {
      this.d.store.linkAll(wanted.map((e) => ({ ref: { kind: 'job', key: keyOf(e.profile, e.job) }, projectId: e.project! })))
      return []
    } catch (e) {
      console.error('[projects] the jobs of the bots could not be linked', e instanceof Error ? e.message : e)
      return wanted
    }
  }

  private writeIndex(): void {
    try {
      const home = this.d.engineHome?.()
      if (home) writeProjectIndex(home, this.d.store, this.d.docs.root())
    } catch (e) {
      console.error('[projects] the index for the bots could not be written', e instanceof Error ? e.message : e)
    }
  }

  // ---- reading ----

  /** Every source is read once for all projects. One that fails leaves the linked items' number (documents: 0). */
  async state(): Promise<ProjectsState> {
    const foldersImported = this.d.store.foldersImported()
    if (!this.enabled()) return { enabled: false, projects: [], proposals: [], sessions: {}, foldersImported, projectContext: false }
    const projectContext = this.projectContext()
    const projects = this.all()
    if (!projects.length) return { enabled: true, projects: [], proposals: await this.shownProposals(), sessions: {}, foldersImported, projectContext }
    const links = projects.flatMap((p) => this.d.store.links(p.id))
    const linkedSessions = links.filter((r) => r.kind === 'session').map((r) => r.key)
    const some = (kind: ItemRef['kind']): boolean => links.some((r) => r.kind === kind)
    const left = this.leftOut()
    const [sessions, jobs, boards, docs] = await Promise.all([
      this.readSessions([...new Set(linkedSessions.map((k) => split(k)[0]))], linkedSessions, OLD_SESSION_TTL_MS),
      some('job') || left.some((l) => l.kind === 'job') ? this.d.cron.cronJobs('all').catch(() => null) : [],
      some('task') || projects.some((p) => p.board) ? this.d.home.boards().catch(() => null) : [],
      Promise.all(projects.map((p) => this.docsOf(p, this.d.docs.names).catch((): DocEntry[] => [])))
    ])
    const apps = this.d.apps()?.store.list() ?? []
    const waiting = new Map<string, number>()
    const open = this.d.inbox.items().filter(countsTowardBadge)
    // A question may have been asked under another id of its conversation, or in a branch that is not on the page.
    await this.eachOf(open.flatMap((i) => (i.sessionId ? [{ profile: i.who, id: i.sessionId }] : [])), (s) => this.sessionProject(s.profile, s.id))
    for (const item of open) {
      const id = this.projectOfInboxItem(item)
      if (id) waiting.set(id, (waiting.get(id) ?? 0) + 1)
    }
    const view = (p: Project, i: number): ProjectView => {
      const own = this.d.store.links(p.id)
      const mySessions = sessions.rows.filter((s) => this.projectOfSession(s.profile, s.id) === p.id)
      const myJobs = jobs?.filter((j) => this.projectOfJob(j) === p.id)
      const myApps = apps.filter((a) => this.projectOfApp(a.slug) === p.id)
      const times = [
        ...mySessions.map((s) => ms(s.lastActive)),
        ...(myJobs ?? []).map((j) => ms(j.last_run_at)),
        ...myApps.map((a) => ms(a.updatedAt)),
        ...docs[i].map((e) => e.mtime ?? 0)
      ]
      return {
        ...p,
        counts: {
          sessions: mySessions.length + new Set(own.filter((r) => r.kind === 'session' && sessions.unread.has(r.key)).map((r) => this.conversations.newest(r.key))).size,
          docs: docs[i].length,
          tasks: this.countTasks(p, own, boards),
          jobs: myJobs?.length ?? own.filter((r) => r.kind === 'job').length,
          apps: myApps.length
        },
        waiting: waiting.get(p.id) ?? 0,
        lastActivity: times.reduce((a, b) => Math.max(a, b), 0) || null
      }
    }
    const linksBy = (kind: ItemRef['kind']): Record<string, string | null> => Object.fromEntries(this.d.store.linksOf(kind).map((l) => [l.key, l.projectId]))
    const [leftItems, proposals] = [await this.readLeft(left, jobs, apps), await this.shownProposals()]
    return {
      enabled: true,
      projects: projects.map(view),
      proposals,
      ...(leftItems.length ? { left: leftItems } : {}),
      sessions: linksBy('session'),
      tasks: linksBy('task'),
      jobs: linksBy('job'),
      apps: linksBy('app'),
      ...(sessions.failed ? { failed: ['sessions' as const] } : {}),
      foldersImported,
      projectContext
    }
  }

  /** What belongs to one project, or with `null` what belongs to none (conversations: each bot's newest page). */
  async items(id: string | null): Promise<ProjectItems> {
    const out: ProjectItems = { sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] }
    if (!this.enabled()) return out
    await this.syncEngine()
    const project = id === null ? null : this.need(id)
    const failed = new Set<ProjectSource>()
    const read = async <K extends ProjectSource>(source: K, get: () => Promise<ProjectItems[K]>): Promise<void> => {
      try {
        out[source] = await get()
      } catch {
        failed.add(source)
      }
    }
    await Promise.all([
      read('sessions', async () => {
        const r = await this.sessionsOf(project)
        if (r.failed) failed.add('sessions')
        return r.rows
      }),
      read('docs', () => (project ? this.docsOf(project, this.d.docs.list) : this.docsOfNone())),
      read('tasks', async () => {
        const r = await this.tasksOf(project)
        if (r.failed) failed.add('tasks')
        return r.rows
      }),
      read('jobs', async () => (await this.d.cron.cronJobs('all')).filter((j) => this.projectOfJob(j) === id)),
      read('apps', async () => ((await this.d.apps()?.views()) ?? []).filter((a) => this.projectOfApp(a.slug) === id))
    ])
    return { ...out, failed: [...failed] }
  }

  // A bot's read tools ask about one item at a time: each of these follows the rules of `items` for its kind, without
  // reading the rest of the project page.

  /** The conversations of `items` alone. `failed`: some could not be read. */
  async projectSessions(id: string): Promise<{ rows: SessionListItem[]; failed: boolean }> {
    if (!this.enabled()) return { rows: [], failed: false }
    return this.sessionsOf(this.need(id))
  }

  /**
   * A conversation of the project under the id it has now, also asked for by an older one; null when it is in another
   * project or in none, or is gone. Fails when the engine cannot be read.
   */
  async projectSession(id: string, profile: string, sessionId: string): Promise<SessionListItem | null> {
    const key = keyOf(profile, sessionId)
    if (!this.enabled() || !validRef({ kind: 'session', key })) return null
    const row = await this.oldSession(key, 0, new Map())
    return row && (await this.findSessionProject(row.profile, row.id)) === id ? row : null
  }

  /** A job of the project; null when it is in another project or in none, or is gone. Fails when the jobs cannot be read. */
  async projectJob(id: string, profile: string, jobId: string): Promise<CronJob | null> {
    const ref: ItemRef = { kind: 'job', key: keyOf(profile, jobId) }
    if (!this.enabled() || !validRef(ref)) return null
    // One that a bot has just made waits in the engine's notes until they are read.
    if (this.d.store.linkState(ref) === undefined) await this.syncEngine()
    if (this.projectOfJob({ id: jobId, profile }) !== id) return null
    return (await this.d.cron.cronJobs(profile)).find((j) => keyOf(j.profile, j.id) === ref.key) ?? null
  }

  /** The task's own link wins, also "taken out"; else the project of its board. */
  projectOfTask(board: string, taskId: string): string | null {
    if (!this.enabled()) return null
    const own = this.d.store.linkState({ kind: 'task', key: taskKey(board, taskId) })
    return own !== undefined ? own : this.projectOfBoard(board)
  }

  /**
   * The project of a conversation, under any of its ids; a branch is in that of the conversation it was made from. What
   * is found is written as a link of its own. Null also when the engine cannot be read.
   */
  async sessionProject(profile: string, id: string): Promise<string | null> {
    return this.findSessionProject(profile, id).catch(() => null)
  }

  /**
   * The rows of a list, each with the `origin` that was found out, so that one without a link surely has no project. What
   * could not be found out in time stays `unknown`, also when a link was found: that reaches the window a little later.
   * `isListed`: rows of the engine's list, which name all ids of a conversation; else any other rows.
   */
  async placeRows<T extends Pick<SessionListItem, 'id' | 'profile' | 'origin'>>(rows: T[], isListed: boolean): Promise<T[]> {
    if (!this.enabled() || !this.all().length) return rows
    const { conversations } = this
    const keyFor = (r: T): string => keyOf(r.profile, r.id)
    const own = rows.filter((r) => validRef({ kind: 'session', key: keyFor(r) }))
    if (isListed) for (const r of own) conversations.learnListed(r as unknown as SessionListItem)
    const open = [...new Set(own.map(keyFor))].filter((k) => !conversations.isKnown(k))
    if (open.length) {
      const until = Date.now() + PLACE_MS
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.eachOf(open, async (k) => void (Date.now() < until && (await conversations.trace(k).catch(() => undefined)))),
        new Promise<void>((done) => (timer = setTimeout(done, PLACE_MS)))
      ])
      clearTimeout(timer)
    }
    const isLinked = (k: string): boolean => this.d.store.linkState({ kind: 'session', key: k }) !== undefined
    const linked = new Set(own.map(keyFor).filter(isLinked))
    this.keepLinks(own.map(keyFor))
    const placed = new Set(own)
    return rows.map((r) => {
      const key = keyFor(r)
      if (!placed.has(r) || linked.has(key)) return r
      const isNone = conversations.isKnown(key) && conversations.project(key).project === undefined
      return { ...r, origin: isNone ? conversations.branchedFrom(key) : ('unknown' as const) }
    })
  }

  // ---- writing ----

  /** `accepts` and `oldFolder` as at `ProjectStore.create`. */
  async create(input: ProjectInput, createdBy: string | null = null, accepts?: { proposal: string; unmoved: string[] }, oldFolder?: string): Promise<Project> {
    this.assertOn()
    if (input.folder !== undefined) await this.checkFolder(input.folder)
    this.assertBoardFree(input.board, null)
    const all = this.all()
    // Someone else's folder may already have the name that this project's slug would give.
    const taken = [...all.map((p) => p.slug), ...all.map((p) => p.folder.split('/')[0].toLowerCase())]
    const folder = input.folder ?? projectSlug(String(input.name ?? ''), taken)
    this.assertFolderFree(folder, null)
    return this.d.store.create({ ...input, folder }, createdBy, accepts, oldFolder)
  }

  async update(id: string, patch: ProjectPatch): Promise<Project> {
    this.assertOn()
    if (patch.folder !== undefined) await this.checkFolder(patch.folder)
    this.need(id)
    this.assertBoardFree(patch.board, id)
    if (patch.folder !== undefined) this.assertFolderFree(patch.folder, id)
    return this.d.store.update(id, patch)
  }

  /** The project and its links only: its folder, board, conversations, jobs and apps stay. */
  async remove(id: string): Promise<void> {
    this.assertOn()
    this.d.store.remove(id)
  }

  /** A conversation is moved under all its ids, so that none of them brings the old project back; when they cannot be read, nothing is changed. */
  async link(ref: ItemRef, id: string | null): Promise<void> {
    const check = (): void => {
      this.assertOn()
      if (!validRef(ref)) throw new LocalizedError('projects.itemInvalid')
      if (id !== null && this.need(id).archived) throw new LocalizedError('projects.archived')
    }
    check()
    const { kind, key } = ref
    if (kind !== 'session') return this.d.store.link({ kind, key }, id)
    const run = this.moveQueue.then(async () => {
      await this.conversations.readAll(key).catch((e) => {
        throw chatError(e)
      })
      check()
      // Asked only now: a new id may have come, with the old project, while it was being read.
      const keys = this.conversations.all(key).filter((k) => !this.deleted.has(k))
      this.d.store.linkAll(keys.map((k) => ({ ref: { kind, key: k }, projectId: id })))
    })
    this.moveQueue = run.catch(() => undefined)
    return run
  }

  /**
   * The folders that the window kept for conversations become projects, once on this machine. A folder goes into the
   * active project of its name, but never two folders into one. What project a folder got is remembered until the end,
   * so an import that was stopped half way goes on where it was. The ids are linked as they are: what a conversation
   * went on as inherits its project. It fails, and is not done, while the engine is needed and cannot be read.
   */
  importFolders(s: FolderState): Promise<void> {
    const run = this.folderQueue.then(async () => {
      this.assertOn()
      if (this.d.store.foldersImported()) return
      for (const f of s.folders) await this.placeFolder(f, s.folders)
      const { keys, error } = await this.findMembers(s.members)
      this.assertOn()
      const projectOf = this.d.store.folderProjects()
      const links = [...keys].flatMap(([id, key]) => {
        const projectId = projectOf.get(s.members[id].folder)
        // The owner may have deleted the project since an earlier try.
        return projectId && this.isUnplaced(key) && this.d.store.get(projectId) ? [{ ref: { kind: 'session' as const, key }, projectId }] : []
      })
      this.d.store.finishFolders(links, !error)
      if (error) throw error.cause
    })
    this.folderQueue = run.catch(() => undefined)
    return run
  }

  private async placeFolder(f: FolderState['folders'][number], all: FolderState['folders']): Promise<void> {
    const { store } = this.d
    const placed = store.folderProjects()
    if (placed.has(f.id)) return
    const nameOf = (x: { name: string }): string => storedName(x.name) || tMain('projects.unnamed')
    const name = nameOf(f)
    const active = store.list()
    const used = new Set(placed.values())
    const there = active.find((p) => sameName(p.name, name) && !used.has(p.id))
    if (there) return store.takeFolder(f.id, there.id)
    const isTaken = (n: string): boolean => active.some((p) => sameName(p.name, n))
    let free = name
    for (let n = 2; isTaken(free) || (free !== name && all.some((x) => sameName(nameOf(x), free))); n++) {
      free = `${storedName(name, PROJECT_LIMITS.name - ` ${n}`.length)} ${n}`
    }
    await this.create({ name: free }, null, undefined, f.id)
  }

  /** The conversation is in no project, and was not taken out of one or deleted. */
  private isUnplaced(key: string): boolean {
    return validRef({ kind: 'session', key }) && !this.deleted.has(key) && this.conversations.project(key).project === undefined
  }

  /**
   * The link keys of the conversations in the old folders, by their id. The bot a folder kept is not believed (0.1.x
   * stored the main bot for a conversation dragged into a folder, whoever had it): each one is asked of that bot first,
   * then of the others. One that nobody has is left out. `error`: some could not be asked for.
   */
  private async findMembers(members: FolderState['members']): Promise<{ keys: Map<string, string>; error?: { cause: unknown } }> {
    const keys = new Map<string, string>()
    let bots: string[]
    try {
      bots = (await this.d.home.profiles()).map((b) => b.name)
    } catch (cause) {
      return { keys, error: { cause } }
    }
    let error: { cause: unknown } | undefined
    const open = Object.entries(members).filter(([id, m]) => this.isUnplaced(keyOf(m.profile, id)))
    await this.eachOf(open, async ([id, m]) => {
      let unread: { cause: unknown } | undefined
      for (const bot of [...bots].sort((a, b) => Number(b === m.profile) - Number(a === m.profile))) {
        try {
          if (!(await this.d.chat.sessionById(id, bot, { archived: true }))) continue
          keys.set(id, keyOf(bot, id))
          return
        } catch (cause) {
          // Another bot may have it.
          unread ??= { cause }
        }
      }
      if (unread) error = unread
    })
    return { keys, error }
  }

  /** For a proposal: the conversation it was made in may leave its project, but nothing else is taken from another one. */
  async takeItem(ref: ItemRef, id: string): Promise<void> {
    if (ref.kind !== 'session') {
      const [board, task] = split(ref.key)
      const owner = ref.kind === 'task' ? this.projectOfTask(board, task) : this.d.store.projectOf(ref)
      if (owner !== null && owner !== id) throw new LocalizedError('projects.itemInvalid')
    }
    return this.link(ref, id)
  }

  /** Puts what was just made into the project it was made in. Never fails: it is made already, and false tells that it has no project. */
  made(ref: ItemRef, id: unknown): boolean {
    let isLinked = false
    this.quietly(() => {
      const p = typeof id === 'string' && this.enabled() ? this.d.store.get(id) : null
      if (!p || p.archived || !validRef(ref)) return
      this.d.store.link(ref, p.id)
      isLinked = true
    })
    return isLinked
  }

  /** The engine made a conversation again under a new id, as nothing had been written into it. The windows keep the first id. */
  sessionRenewed(profile: string, from: string, to: string): void {
    this.conversations.learn(keyOf(profile, to), { id: from, branch: false })
    this.keepLinks([keyOf(profile, to)])
  }

  itemDeleted(...refs: ItemRef[]): void {
    this.quietly(() => this.d.store.dropItems(refs))
  }

  /** `ids`: all that the engine deleted. After the moves that were asked before it, so that none writes a link back. Never fails. */
  sessionsDeleted(profile: string, ids: readonly string[]): Promise<void> {
    const run = this.moveQueue.then(() => {
      const keys = new Set(ids.flatMap((id) => this.conversations.ids(keyOf(profile, id))))
      for (const k of keys) this.deleted.add(k)
      this.quietly(() => this.d.store.dropItems([...keys].map((key) => ({ kind: 'session', key }))))
    })
    this.moveQueue = run
    return run
  }

  /** The project's board, made now when it has none yet, or when it was made on the other machine and is not here. */
  async ensureBoard(id: string): Promise<string> {
    this.assertOn()
    this.need(id)
    const run = this.boardQueue.then(() => this.makeBoard(id))
    this.boardQueue = run.catch(() => undefined)
    return run
  }

  /** With the kanban on: the missing board of each active project. One that cannot be made now waits for the next time. */
  private async ensureBoards(): Promise<void> {
    if (!this.enabled() || !this.d.kanban?.()) return
    for (const p of this.d.store.list()) {
      const board = p.board ?? ''
      if (this.boarded.has(`${p.id}/${board}`)) continue
      this.boarded.add(`${p.id}/${board}`)
      try {
        this.boarded.add(`${p.id}/${await this.ensureBoard(p.id)}`)
      } catch (e) {
        this.boarded.delete(`${p.id}/${board}`)
        if (!(e instanceof LocalizedError)) console.error('[projects] a board could not be made', e instanceof Error ? e.message : e)
        return
      }
    }
  }

  /** The absolute path of the project's documents folder, made now when it is missing; null without a documents root. */
  async ensureFolder(id: string): Promise<string | null> {
    const dir = await this.folderPath(id)
    if (dir) await mkdir(dir, { recursive: true })
    return dir
  }

  /** The same path, whether the folder is there or not. */
  async folderPath(id: string): Promise<string | null> {
    this.assertOn()
    return this.checkFolder(this.need(id).folder)
  }

  /** A path that leads into the documents folder, relative to it; any other one as it is. */
  async docPath(path: string): Promise<string> {
    const root = this.d.docs.root()
    const abs = path.startsWith('~/') ? join(this.d.docs.home, path.slice(2)) : path
    if (!root || !isAbsolute(abs) || abs.split(/[\\/]/).includes('..')) return path
    for (const r of [root, await realpath(root).catch(() => root)]) if (inside(abs, r)) return relative(r, abs) || path
    return path
  }

  /**
   * Moves a document, or a folder of them, into the project's folder. Only from the documents folder, and never what is in
   * another project or holds one. A link in the path must not hide that, so it is asked of the real places. `seen`: no
   * more than this may be moved.
   */
  async takeDoc(id: string, path: string, seen?: DocNow): Promise<void> {
    this.assertOn()
    if (!path) throw new LocalizedError('docs.outside')
    if (this.need(id).archived) throw new LocalizedError('projects.archived')
    const [root, dir, rel] = [this.d.docs.root(), await this.folderPath(id), await this.docPath(path)]
    if (!root || !dir || isAbsolute(rel)) throw new LocalizedError('docs.outside')
    const given = await createRootGuard(() => [root], this.d.docs.home, this.d.docs.sensitive).check(`${root}/${rel}`, { mustExist: true })
    const [real, realRoot] = [await realpath(given), await realpath(root)]
    const within = relative(realRoot, real)
    const refuse = (): never => {
      throw new LocalizedError('projects.itemInvalid')
    }
    if ([relative(root, given), within].some((r) => r.split(sep).some((s) => s.startsWith('.')))) refuse()
    const projects = await Promise.all(this.all().map(async (p) => ({ id: p.id, folder: join(root, p.folder), real: await realish(join(root, p.folder)) })))
    if (projects.some((p) => p.id !== id && inside(real, p.real))) refuse()
    if (inside(real, await realish(dir))) return
    // Also as it is written: without a folder on the way to it, or a link in that, a project would lose its own.
    if (projects.some((p) => inside(p.real, real) || inside(p.folder, given))) refuse()
    if (!this.d.docs.move) throw new LocalizedError('common.unavailable')
    if (seen && !seen.unread && isMoreThan(await this.docReader.fresh(path, true), seen)) throw new LocalizedError('projects.contentsChanged')
    await this.ensureFolder(id)
    // By its real place, under the root as the documents page writes it: its history is kept under that path.
    await this.d.docs.move([join(root, within)], dir)
    // Nothing is stored of it, but the numbers are others now.
    this.emit('changed')
  }

  /** What stands now at the path of a proposed document, as `takeDoc` would find it. */
  docNow(path: string): Promise<DocNow> {
    return this.docReader.fresh(path)
  }

  /** What an approved proposal could not move stays as it is, and is not told of any more. For the owner's own calls only. */
  async leaveOut(item: Pick<LeftItem, 'kind' | 'key'>): Promise<void> {
    this.assertOn()
    const { kind, key } = item
    if (!LEFT_KINDS.includes(kind) || !key) throw new LocalizedError('projects.itemInvalid')
    this.d.store.dismissLeft({ kind, key })
  }

  /** A card that nobody is named for waits on the board. */
  async createTask(id: string, input: ProjectTaskInput): Promise<{ board: string; id: string }> {
    this.assertOn()
    if (this.need(id).archived) throw new LocalizedError('projects.archived')
    // Before the board is made for it.
    if (!input.title.trim()) throw new LocalizedError('home.emptyTaskTitle')
    const board = await this.ensureBoard(id)
    return { board, ...(await this.d.home.createTask(board, { ...input, status: 'ready' })) }
  }

  // ---- bots ----

  renameProfile(from: string, to: string): void {
    this.conversations.clear()
    this.d.store.renameProfile(from, to)
  }

  dropProfile(profile: string): void {
    this.conversations.clear()
    this.d.store.dropProfile(profile)
  }

  // ---- internals ----

  private all(): Project[] {
    return [...this.d.store.list(), ...this.d.store.list({ archived: true })]
  }

  private need(id: string): Project {
    const p = this.d.store.get(id)
    if (!p) throw new LocalizedError('projects.notFound')
    return p
  }

  private assertOn(): void {
    if (!this.enabled()) throw new LocalizedError('projects.off')
  }

  private linked(id: string, kind: ItemRef['kind']): string[] {
    return this.d.store.links(id).filter((r) => r.kind === kind).map((r) => r.key)
  }

  /** As `sessionProject`, but it fails when the engine cannot be read. */
  private async findSessionProject(profile: string, id: string): Promise<string | null> {
    const key = keyOf(profile, id)
    if (!this.enabled() || !validRef({ kind: 'session', key })) return null
    await this.conversations.trace(key)
    this.keepLinks([key])
    return this.projectOfSession(profile, id)
  }

  /** As far as it is known without reading. */
  private projectOfSession(profile: string, id: string): string | null {
    return this.conversations.project(keyOf(profile, id)).project ?? null
  }

  /** Writes the project that these conversations have through an older id or the one they were branched from as their own. */
  private keepLinks(keys: string[]): void {
    const links = new Map<string, string | null>()
    for (const key of keys) {
      const { project, path } = this.conversations.project(key)
      if (project !== undefined) for (const k of path) if (!this.deleted.has(k)) links.set(k, project)
    }
    // When it cannot be written now, it is found again the next time.
    this.quietly(() => this.d.store.linkAll([...links].map(([key, projectId]) => ({ ref: { kind: 'session', key }, projectId }))))
  }

  private quietly(write: () => void): void {
    try {
      write()
    } catch (e) {
      console.error('[projects] a link could not be saved', e instanceof Error ? e.message : e)
    }
  }

  /** What the approved proposals could not move, without what the owner has placed since, or wants in no project. */
  private leftOut(): LeftItem[] {
    const out = new Map<string, LeftItem>()
    for (const p of this.d.store.proposals()) {
      if (p.status !== 'created' || !p.projectId || !this.d.store.get(p.projectId)) continue
      for (const what of p.left ?? []) {
        const ref = p.items.find((r) => `${r.kind}:${r.key}` === what)
        if (!ref) out.set(`doc:${what}`, { kind: 'doc', key: what, title: basename(what) })
        else if (ref.kind === 'session' ? this.isUnplaced(ref.key) : ref.kind === 'task' ? this.isLooseTask(ref) : this.d.store.projectOf(ref) === null) {
          out.set(what, { ...ref, title: p.titles?.[ref.key] ?? null })
        }
      }
    }
    return [...out.values()]
  }

  private async readDoc(path: string, onProgress: () => void): Promise<DocNow> {
    const [root, rel] = [this.d.docs.root(), await this.docPath(path)]
    if (!root || isAbsolute(rel)) return { kind: 'gone' }
    const given = await createRootGuard(() => [root], this.d.docs.home, this.d.docs.sensitive).check(`${root}/${rel}`, { mustExist: true })
    const [real, realRoot] = [await realpath(given), await realpath(root)]
    if ([relative(root, given), relative(realRoot, real)].some((r) => r.split(sep).some((s) => s.startsWith('.')))) return { kind: 'gone' }
    return (await stat(real)).isDirectory() ? readFolder(real, onProgress) : { kind: 'file' }
  }

  private isLooseTask(ref: ItemRef): boolean {
    return this.d.store.linkState(ref) === undefined && this.projectOfBoard(split(ref.key)[0]) === null
  }

  /** With their titles, and without those that are gone. */
  private async readLeft(left: LeftItem[], jobs: CronJob[] | null, apps: PublishedApp[]): Promise<LeftItem[]> {
    const gone = new Set<LeftItem>()
    const titled = (l: LeftItem, of: string | null | undefined): void => {
      if (of === undefined) gone.add(l)
      else l.title = of
    }
    await this.eachOf(left, async (l) => {
      if (l.kind === 'job') {
        const job = jobs?.find((j) => keyOf(j.profile, j.id) === l.key)
        if (jobs) titled(l, job && (job.name || job.id))
      } else if (l.kind === 'app') titled(l, apps.find((a) => a.slug === l.key)?.title)
      else if (l.kind === 'session') {
        try {
          const row = await this.oldSession(l.key, OLD_SESSION_TTL_MS, new Map())
          titled(l, row ? row.title || row.preview : undefined)
        } catch {
          // It is still left out.
        }
      } else if (l.kind === 'doc' && !(await this.isLooseDoc(l.key))) gone.add(l)
    })
    return left.filter((l) => !gone.has(l))
  }

  /**
   * With what is not stored of them: what stands at the paths of their documents, and the title of the conversations that
   * are shown, which these mostly get later than the proposal is made.
   */
  private async shownProposals(): Promise<ProjectProposal[]> {
    const titles = new Map<string, string>()
    const list = this.d.store.proposals()
    const shown = (p: ProjectProposal): string[] =>
      p.items.filter((r) => r.kind === 'session' && (p.status === 'waiting' || p.left?.includes(`session:${r.key}`))).map((r) => r.key)
    await this.eachOf(new Set(list.flatMap(shown)), async (key) => {
      const row = await this.oldSession(key, OLD_SESSION_TTL_MS, new Map()).catch(() => null)
      const title = row?.title || row?.preview
      if (title) titles.set(key, title)
    })
    const docs = new Map<string, DocNow>()
    const paths = new Set(list.flatMap((p) => (p.status === 'waiting' ? p.docs : [])))
    this.docReader.retain(paths)
    await Promise.all([...paths].map(async (path) => docs.set(path, await this.docReader.shown(path))))
    return list.map((x) => {
      const p = x.status === 'waiting' && x.docs.length ? { ...x, docsNow: Object.fromEntries(x.docs.map((path) => [path, docs.get(path)!])) } : x
      const own = shown(p).flatMap((key) => (titles.has(key) ? [[key, titles.get(key)!]] : []))
      return own.length ? { ...p, titles: { ...p.titles, ...Object.fromEntries(own) } } : p
    })
  }

  /** It is where it was, under the documents folder: what is outside of that can be in no project. */
  private async isLooseDoc(path: string): Promise<boolean> {
    const root = this.d.docs.root()
    if (!root || isAbsolute(path) || path.split(/[\\/]/).includes('..')) return false
    if (this.all().some((p) => inside(join(root, path), join(root, p.folder)))) return false
    return stat(join(root, path)).then(() => true, (e) => (e as NodeJS.ErrnoException).code !== 'ENOENT')
  }

  private async eachOf<T>(list: Iterable<T>, run: (x: T) => Promise<unknown>): Promise<void> {
    const left = [...list]
    const worker = async (): Promise<void> => {
      for (let x = left.shift(); x !== undefined; x = left.shift()) await run(x)
    }
    await Promise.all(Array.from({ length: READS_AT_ONCE }, worker))
  }

  private projectOfJob(j: Pick<CronJob, 'id' | 'profile'>): string | null {
    return this.d.store.projectOf({ kind: 'job', key: keyOf(j.profile, j.id) })
  }

  private projectOfApp(slug: string): string | null {
    return this.d.store.projectOf({ kind: 'app', key: slug })
  }

  private projectOfBoard(board: string): string | null {
    return this.all().find((p) => p.board === board)?.id ?? null
  }

  private projectOfInboxItem(i: InboxItem): string | null {
    const board = i.board ?? i.ask?.board
    const task = i.taskId ?? i.ask?.taskId
    if (board) return task ? this.projectOfTask(board, task) : this.projectOfBoard(board)
    if (i.sessionId) return this.projectOfSession(i.who, i.sessionId)
    return i.jobId ? this.projectOfJob({ id: i.jobId, profile: i.cronProfile ?? MAIN_BOT }) : null
  }

  /**
   * Each bot's newest page of conversations, and those of `wanted` that are not on it. `unread`: the wanted ones that
   * could not be read; `failed`: something could not. With `maxAge` an old one may come from memory. A conversation is
   * one row, under its newest id.
   */
  private async readSessions(profiles: string[], wanted: string[], maxAge = 0): Promise<{ rows: SessionListItem[]; unread: Set<string>; failed: boolean }> {
    const rows = new Map<string, SessionListItem>()
    const unread = new Set<string>()
    const old = new Set<string>()
    let failed = false
    const { conversations } = this
    await Promise.all(
      profiles.map(async (profile) => {
        const mine = wanted.filter((k) => split(k)[0] === profile)
        try {
          const r = await this.d.chat.sessionsPage({ profile })
          // An engine that is still starting answers with an empty list, which is not "no conversations".
          if (r.state !== 'ready') throw new Error(r.state)
          for (const s of r.sessions) {
            rows.set(keyOf(s.profile, s.id), s)
            conversations.learnListed(s)
          }
          const shown = new Set(r.sessions.flatMap((s) => conversations.ids(keyOf(s.profile, s.id))))
          for (const k of mine) if (!shown.has(k) && !shown.has(conversations.newest(k))) old.add(conversations.newest(k))
        } catch {
          failed = true
          for (const k of mine) unread.add(k)
        }
      })
    )
    await this.eachOf(old, async (key) => {
      const asked = wanted.filter((k) => conversations.newest(k) === key)
      try {
        const row = await this.oldSession(key, maxAge, rows)
        if (row) rows.set(keyOf(row.profile, row.id), row)
      } catch {
        failed = true
        for (const k of asked) unread.add(k)
      }
    })
    await this.eachOf([...rows.keys()].filter((k) => !conversations.isKnown(k)), async (key) => {
      await conversations.trace(key).catch(() => (failed = true))
    })
    for (const key of [...rows.keys()]) {
      const [, ...older] = conversations.ids(key)
      for (const k of older) rows.delete(k)
      for (const k of [key, ...older]) unread.delete(k)
    }
    this.keepLinks([...rows.keys()])
    return { rows: [...rows.values()], unread, failed }
  }

  /** The row under the id that the conversation has now; null: deleted or archived. */
  private async oldSession(key: string, maxAge: number, rows: ReadonlyMap<string, SessionListItem>): Promise<SessionListItem | null> {
    const hit = this.oldSessions.get(key)
    if (hit && Date.now() - hit.at < maxAge) return hit.row
    const [profile, id] = split(key)
    let row = await this.d.chat.sessionById(id, profile)
    if (row?.wentOn) {
      const now = await this.conversations.findNewest(key)
      if (now !== key) row = rows.get(now) ?? (await this.d.chat.sessionById(split(now)[1], profile))
    }
    if (row?.origin && row.origin !== 'unknown') this.conversations.learn(keyOf(row.profile, row.id), row.origin)
    if (!row && (await this.isGone(key))) this.itemDeleted(...this.conversations.ids(key).map((k): ItemRef => ({ kind: 'session', key: k })))
    this.remember(key, row)
    return row
  }

  /**
   * The bot surely does not have the conversation (it was deleted where the app did not see it). Not an archived one, and
   * not a 404 of a bot that the engine does not serve (now): that is no answer about the conversation.
   */
  private async isGone(key: string): Promise<boolean> {
    const [profile, id] = split(key)
    try {
      await this.d.http.get(`/api/sessions/${encodeURIComponent(id)}`, { profile })
      return false
    } catch (e) {
      return e instanceof EngineHttpError && e.status === 404 && saysSessionNotFound(e.body)
    }
  }

  private remember(key: string, row: SessionListItem | null): void {
    const now = Date.now()
    this.oldSessions.delete(key)
    this.oldSessions.set(key, { at: now, row })
    for (const [k, v] of this.oldSessions) {
      if (this.oldSessions.size <= OLD_SESSIONS_KEPT && now - v.at < OLD_SESSION_TTL_MS) break
      this.oldSessions.delete(k)
    }
  }

  /** From the boards' own totals (one request), corrected with the tasks that are linked one by one. */
  private countTasks(p: Project, own: ItemRef[], boards: BoardInfo[] | null): number {
    const linked = own.filter((r) => r.kind === 'task' && split(r.key)[0] !== p.board)
    if (!boards) return linked.length
    const exists = new Set(boards.map((b) => b.slug))
    const total = boards.find((b) => b.slug === p.board)?.total ?? 0
    return Math.max(0, total - (p.board ? this.movedOut(p.board, p.id) : 0)) + linked.filter((r) => exists.has(split(r.key)[0])).length
  }

  /** Tasks of the board that were put into another project, or into none. */
  private movedOut(board: string, id: string): number {
    return this.d.store.taskLinks().filter((l) => split(l.key)[0] === board && l.projectId !== id).length
  }

  /** Of `project`, or with null of none; newest first. */
  private async sessionsOf(project: Project | null): Promise<{ rows: SessionListItem[]; failed: boolean }> {
    const id = project?.id ?? null
    const linked = project ? this.linked(project.id, 'session') : []
    const profiles = project ? [...new Set(linked.map((k) => split(k)[0]))] : (await this.d.home.profiles()).map((b) => b.name)
    const r = await this.readSessions(profiles, linked)
    return { rows: r.rows.filter((s) => this.projectOfSession(s.profile, s.id) === id).sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0)), failed: r.failed }
  }

  private async tasksOf(project: Project | null): Promise<{ rows: TaskRow[]; failed: boolean }> {
    const id = project?.id ?? null
    const links = this.d.store.taskLinks().filter((l) => l.projectId === id).map((l) => split(l.key)[0])
    if (project && !project.board && !links.length) return { rows: [], failed: false }
    const boards = (await this.d.home.boards()).map((b) => b.slug)
    const wanted = boards.filter((b) => links.includes(b) || (project ? b === project.board : this.projectOfBoard(b) === null))
    let failed = false
    const rows = await Promise.all(
      wanted.map(async (board): Promise<TaskRow[]> => {
        try {
          const v = await this.d.home.board(board)
          return v.columns
            .filter((c) => c.name !== 'archived')
            .flatMap((c) => c.tasks.map((t) => ({ ...t, board })))
            .filter((t) => this.projectOfTask(board, t.id) === id)
        } catch {
          failed = true
          return []
        }
      })
    )
    return { rows: rows.flat(), failed }
  }

  /** A folder that nobody has needed yet is an empty one. */
  private async docsOf(p: Project, list: (dir: string) => Promise<DocListing>): Promise<DocEntry[]> {
    const dir = await this.checkFolder(p.folder)
    return dir ? this.listing(dir, list) : []
  }

  /** The documents root without the folders of the projects. */
  private async docsOfNone(): Promise<DocEntry[]> {
    const root = this.d.docs.root()
    if (!root) return []
    const folders = this.all().map((p) => join(root, p.folder))
    return (await this.listing(root, this.d.docs.list)).filter((e) => !folders.some((f) => inside(join(root, e.name), f)))
  }

  private async listing(dir: string, list: (dir: string) => Promise<DocListing>): Promise<DocEntry[]> {
    try {
      await stat(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
    const r = await list(dir)
    if (r.error) throw new Error(r.error)
    return r.entries
  }

  /** The absolute path of a project folder, refused when it is (or a symlink leads) outside the documents root. */
  private async checkFolder(folder: string): Promise<string | null> {
    const root = this.d.docs.root()
    if (!root) return null
    try {
      // Joined as text: `..` must reach the guard, not be resolved away.
      return await createRootGuard(() => [root], this.d.docs.home, this.d.docs.sensitive).check(`${root}/${folder.replace(/\\/g, '/')}`, { noSymlink: false })
    } catch {
      throw new LocalizedError('projects.folderInvalid')
    }
  }

  /** A document is in at most one project, so neither folder may contain the other. */
  private assertFolderFree(folder: string, self: string | null): void {
    const a = join('/', folder.replace(/\\/g, '/'))
    for (const p of this.all()) {
      const b = join('/', p.folder)
      if (p.id !== self && (inside(a, b) || inside(b, a))) throw new LocalizedError('projects.folderTaken')
    }
  }

  private assertBoardFree(board: string | null | undefined, self: string | null): void {
    if (board === undefined || board === null) return
    if (!BOARD.test(board)) throw new LocalizedError('projects.boardInvalid')
    const owner = this.projectOfBoard(board)
    if (owner !== null && owner !== self) throw new LocalizedError('projects.boardTaken')
  }

  /** Only ever with a free slug: the engine would rename the board that has a taken one. */
  private async makeBoard(id: string): Promise<string> {
    for (;;) {
      const inEngine = await this.d.home.boardSlugs()
      this.assertOn()
      const { slug, name, board } = this.need(id)
      if (board) {
        // The project has the same board on both machines, so never another slug.
        if (!inEngine.includes(board)) {
          await this.d.home.createBoard(board, name)
          this.emit('board')
        }
        return this.need(id).board ?? board
      }
      const made = await this.d.home.createBoard(projectSlug(slug, [...inEngine, ...this.all().flatMap((p) => p.board ?? [])]), name)
      this.emit('board')
      // The owner may have picked a board for this project meanwhile (it stays), or given this one to another project.
      const now = this.need(id)
      if (now.board) return now.board
      if (this.projectOfBoard(made) !== null) continue
      this.d.store.update(id, { board: made })
      return made
    }
  }
}
