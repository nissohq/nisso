import { useSyncExternalStore } from 'react'
import { countsTowardBadge, type InboxItem } from '../../shared/inbox'
import { decodeError } from '../../shared/i18n/errors'
import type { NissoApi } from '../../shared/ipc'
import type { SessionListItem } from '../../shared/chat'
import type { LeftItem, ProjectProposal, ProjectsState, ProjectView } from '../../shared/projects'

const RETRY_MS = [2_000, 5_000, 10_000]
/** The numbers and the last activity change with no push. */
const POLL_MS = 60_000

/** The id of the project that something is in; null: in none; undefined: that is not known now, so it must not be said. */
export type Membership = string | null | undefined

export interface Projects {
  /** False until the first answer: then nothing is known of projects. */
  loaded: boolean
  /** The computer that this phone is paired with has an older app, without projects: the same as the feature off. */
  isMissing: boolean
  /** With the feature off no screen may show anything of projects. */
  enabled: boolean
  /** The bots are told their conversation's project (`ProjectsState.projectContext`); an older computer does not say so. */
  projectContext: boolean
  /** Archived ones too. */
  projects: ProjectView[]
  foldersImported: boolean
  /** What approved proposals could not move, while it is in no project. */
  left: LeftItem[]
  byId(id: string | null | undefined): ProjectView | null
  /** What a bot proposed, decided or not; null for an id that this Nisso does not know. */
  proposal(id: string | null | undefined): ProjectProposal | null
  /**
   * Where an approval has moved a document, or the folder that it was in; null when none did. Paths under the documents
   * folder. `rev` changes with what is in the project's folder, as the documents move after the project is made.
   */
  movedDoc(path: string): { path: string; rev: string } | null
  /** The id of the conversation's project; `lineage`: the other ids that it has had. */
  ofSession(profile: string | null | undefined, id: string, lineage?: readonly string[]): string | null
  ofJob(profile: string | null | undefined, id: string): string | null
  /** The id of the project that the item is about, as the numbers of the projects count it. */
  ofItem(item: InboxItem): string | null
  /** Where the row of a list belongs, as far as the one answer about all projects tells. */
  sessionIn(row: Pick<SessionListItem, 'id' | 'lineage' | 'origin'> & { profile?: string | null }): Membership
  taskIn(board: string, id: string): Membership
  jobIn(profile: string | null | undefined, id: string): Membership
  appIn(slug: string): Membership
  /** How many of these conversations are in the project. */
  countSessions(projectId: string, ids: ReadonlySet<string>): number
}

const keyOf = (profile: string | null | undefined, id: string): string => `${profile || 'default'}/${id}`

function viewOf(s: ProjectsState | null, isMissing = false): Projects {
  // A phone can be paired with an older Nisso, whose answer has not all of it.
  const projects = s?.projects ?? []
  const sessions = new Map(Object.entries(s?.sessions ?? {}))
  const linkOf = (profile: string | null | undefined, ids: readonly string[]): Membership => ids.map((x) => sessions.get(keyOf(profile, x))).find((x) => x !== undefined)
  const ofSession: Projects['ofSession'] = (profile, id, lineage = []) => linkOf(profile, [id, ...lineage]) ?? null
  const areSessionsShort = s?.failed?.includes('sessions') === true
  // An older app does not send every kind.
  const ownLink = (links: Record<string, string | null> | undefined, key: string): Membership => (links ? links[key] ?? null : projects.length ? undefined : null)
  const ofJob: Projects['ofJob'] = (profile, id) => s?.jobs?.[keyOf(profile, id)] ?? null
  return {
    loaded: s !== null,
    isMissing,
    enabled: s?.enabled === true,
    projectContext: s?.projectContext === true,
    projects,
    foldersImported: s?.foldersImported === true,
    left: s?.left ?? [],
    byId: (id) => projects.find((p) => p.id === id) ?? null,
    proposal: (id) => s?.proposals?.find((p) => p.id === id) ?? null,
    movedDoc: (path) => {
      for (const p of [...(s?.proposals ?? [])].reverse()) {
        const project = p.status === 'created' ? projects.find((x) => x.id === p.projectId) : undefined
        const from = project && p.docs.find((d) => !p.left?.includes(d) && `${path}/`.startsWith(`${d.replace(/\/+$/, '')}/`))?.replace(/\/+$/, '')
        if (project && from) return { path: `${project.folder}/${from.slice(from.lastIndexOf('/') + 1)}${path.slice(from.length)}`, rev: `${p.id}:${project.counts.docs}` }
      }
      return null
    },
    ofSession,
    ofJob,
    ofItem: (i) => {
      const board = i.board ?? i.ask?.board
      const task = i.taskId ?? i.ask?.taskId
      if (board) {
        const own = task ? s?.tasks?.[`${board}/${task}`] : undefined
        return own !== undefined ? own : (projects.find((p) => p.board === board)?.id ?? null)
      }
      if (i.sessionId) return ofSession(i.who, i.sessionId)
      return i.jobId ? ofJob(i.cronProfile, i.jobId) : null
    },
    sessionIn: (row) => {
      const { origin, lineage = [] } = row
      const own = linkOf(row.profile, [row.id, ...lineage])
      if (own !== undefined) return own
      if (origin === 'unknown') return projects.length ? undefined : null
      const from = origin ? linkOf(row.profile, [origin.id]) : undefined
      if (from !== undefined) return from
      return areSessionsShort && (origin || lineage.length) ? undefined : null
    },
    taskIn: (board, id) => {
      const own = s?.tasks?.[`${board}/${id}`]
      if (own !== undefined) return own
      return s?.tasks || !projects.length ? (projects.find((p) => p.board === board)?.id ?? null) : undefined
    },
    jobIn: (profile, id) => ownLink(s?.jobs, keyOf(profile, id)),
    appIn: (slug) => ownLink(s?.apps, slug),
    countSessions: (projectId, ids) => {
      let n = 0
      for (const [key, id] of sessions) if (id === projectId && ids.has(key.slice(key.lastIndexOf('/') + 1))) n++
      return n
    }
  }
}

/** One list of projects for the whole window: every component reads the same one, and they share one request. */
class ProjectsStore {
  private view = viewOf(null)
  private state: ProjectsState | null = null
  private json = ''
  private inboxKey = ''
  private attempts = 0
  private again = false
  private inflight: Promise<boolean> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private offs: (() => void)[] = []
  private readonly listeners = new Set<() => void>()

  constructor(private readonly api: NissoApi) {}

  get = (): Projects => this.view

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.listeners.size === 1) this.start()
    return () => {
      this.listeners.delete(fn)
      if (!this.listeners.size) this.stop()
    }
  }

  /** What changed while a request was on its way may not be in its answer: then it is asked once more. False: no answer came. */
  refresh = (): Promise<boolean> => {
    if (this.inflight) {
      this.again = true
      return this.inflight
    }
    this.inflight = this.load().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  /** It was switched. Where the projects cannot be read again now, the rest of the last answer stays. */
  switched = async (on: boolean): Promise<void> => {
    await this.refresh()
    if (this.attempts && this.state) this.set({ ...this.state, enabled: on })
  }

  private start(): void {
    const changed = (): void => void this.refresh()
    const waiting = (items: InboxItem[]): void => {
      const key = (Array.isArray(items) ? items : []).filter((i) => countsTowardBadge(i)).map((i) => i.key).join('\n')
      if (key === this.inboxKey) return
      this.inboxKey = key
      changed()
    }
    // A part of the api is missing from an older one.
    this.offs = [this.api.onProjects?.(changed), this.api.onInbox?.(waiting)].filter((off) => typeof off === 'function')
    changed()
  }

  private stop(): void {
    for (const off of this.offs) off()
    this.offs = []
    if (this.timer) clearTimeout(this.timer)
  }

  private async load(): Promise<boolean> {
    if (this.timer) clearTimeout(this.timer)
    let next = POLL_MS
    try {
      do {
        this.again = false
        const s = await this.api.projects?.()
        if (s) this.set(s)
      } while (this.again && this.listeners.size)
      this.attempts = 0
    } catch (e) {
      // What an older app answers to a call that it does not know.
      if (decodeError(e)?.code === 'mobile.macOnly') this.missing()
      else next = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]
    }
    if (this.listeners.size && typeof this.api.projects === 'function') this.timer = setTimeout(() => void this.refresh(), next)
    return this.attempts === 0
  }

  private missing(): void {
    this.attempts = 0
    if (this.view.isMissing) return
    this.json = ''
    this.state = null
    this.view = viewOf(null, true)
    for (const fn of this.listeners) fn()
  }

  private set(s: ProjectsState): void {
    const json = JSON.stringify(s)
    if (json === this.json) return
    this.json = json
    this.state = s
    this.view = viewOf(s)
    for (const fn of this.listeners) fn()
  }
}

// By the api object, so that a replaced `window.nisso` (tests) starts with nothing.
const stores = new WeakMap<object, ProjectsStore>()
const NO_API = {} as NissoApi
function storeOf(api: NissoApi = NO_API): ProjectsStore {
  let s = stores.get(api)
  if (!s) stores.set(api, (s = new ProjectsStore(api)))
  return s
}

export function useProjects(): Projects {
  const store = storeOf(window.nisso)
  return useSyncExternalStore(store.subscribe, store.get)
}

/** False: no answer came, so what is known may be old. */
export const refreshProjects = (): Promise<boolean> => storeOf(window.nisso).refresh()

export const projectsSwitched = (on: boolean): Promise<void> => storeOf(window.nisso).switched(on)

// As it is known now, without waiting for the window to be drawn again.
export const proposalNow = (id: string): ProjectProposal | null => storeOf(window.nisso).get().proposal(id)
export const hasProject = (id: string): boolean => storeOf(window.nisso).get().byId(id) !== null
