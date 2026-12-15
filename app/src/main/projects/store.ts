import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { LocalizedError } from '../../shared/i18n/errors'
import { cleanProjectDescription, cleanProjectName, PROJECT_COLORS, PROJECT_LIMITS, projectSlug } from '../../shared/projects'
import type { ItemRef, LeftItem, Project, ProjectInput, ProjectItemKind, ProjectPatch, ProjectProposal } from '../../shared/projects'
import type { StateFile } from '../state-file'

/** The persisted shape; values this store has no API for are kept as they are. */
type Raw = Record<string, unknown> & { v?: number; enabled?: boolean; projects?: unknown; links?: unknown; deleted?: unknown; proposals?: unknown }

/** `unmoved`: the approval is still moving these; after a crash they are what was left out. */
type StoredProposal = ProjectProposal & { unmoved?: string[] }

/** An import of the old folders that has not come to its end. */
interface FolderImport {
  projects: Record<string, string>
}

const KINDS: readonly ProjectItemKind[] = ['session', 'job', 'app', 'task']
/** Kinds whose "no project" is remembered, so nothing falls back to a parent conversation or the task's board. */
const KEEPS_NULL: readonly ProjectItemKind[] = ['session', 'task']

const linkKey = (r: ItemRef): string => `${r.kind}:${r.key}`
const refOf = (k: string): ItemRef => {
  const i = k.indexOf(':')
  return { kind: k.slice(0, i) as ProjectItemKind, key: k.slice(i + 1) }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const time = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Cut to the longest a name may be, and cleaned again: the cut can go through a character, or an emoji of several parts. */
export const storedName = (v: unknown, max: number = PROJECT_LIMITS.name): string =>
  cleanProjectName(cleanProjectName(v).slice(0, max).replace(/[\uD800-\uDBFF]$/, ''))
const storedDescription = (v: unknown): string => cleanProjectDescription(v).slice(0, PROJECT_LIMITS.description)

/** Relative to the documents root: no absolute path, no `..`, not empty. Null otherwise. */
function cleanFolder(v: unknown): string | null {
  if (typeof v !== 'string' || /^([\\/]|[A-Za-z]:)/.test(v) || v.includes('\0')) return null
  const parts = v.split(/[\\/]+/).filter((s) => s !== '' && s !== '.')
  return !parts.length || parts.includes('..') ? null : parts.join('/')
}

/** The stored projects; a missing or invalid field gets its default, so only an entry without an id is left out. */
function loadProjects(v: unknown): Project[] {
  const out: Project[] = []
  for (const x of Array.isArray(v) ? v : []) {
    if (!x || typeof x !== 'object') continue
    const p = x as Record<string, unknown>
    const id = text(p.id)
    if (!id || out.some((o) => o.id === id)) continue
    const name = storedName(p.name) || text(p.slug) || id
    const slug = /^[a-z0-9]+(-[a-z0-9]+)*$/.test(text(p.slug)) ? text(p.slug) : projectSlug(name, out.map((o) => o.slug))
    out.push({
      ...p,
      id,
      slug,
      name,
      color: PROJECT_COLORS.includes(text(p.color)) ? text(p.color) : PROJECT_COLORS[0],
      description: storedDescription(p.description),
      folder: cleanFolder(p.folder) ?? slug,
      board: text(p.board) || null,
      createdBy: text(p.createdBy) || null,
      createdAt: time(p.createdAt) ?? time(p.updatedAt) ?? 0,
      updatedAt: time(p.updatedAt) ?? time(p.createdAt) ?? 0,
      archived: p.archived === true
    })
  }
  return out
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

const PROPOSAL_STATES: readonly ProjectProposal['status'][] = ['waiting', 'created', 'rejected', 'replaced']

function loadProposals(v: unknown): StoredProposal[] {
  const out: StoredProposal[] = []
  for (const x of Array.isArray(v) ? v : []) {
    if (!x || typeof x !== 'object') continue
    const p = x as Record<string, unknown>
    const [id, profile, name] = [text(p.id), text(p.profile), storedName(p.name)]
    const status = PROPOSAL_STATES.find((s) => s === p.status)
    if (!id || !profile || !name || !status || out.some((o) => o.id === id)) continue
    const titles = Object.entries(p.titles && typeof p.titles === 'object' ? p.titles : {}).filter(([, t]) => typeof t === 'string')
    const left = [...strings(p.left), ...strings(p.unmoved)]
    out.push({
      id,
      profile,
      session: text(p.session) || null,
      name,
      color: PROJECT_COLORS.includes(text(p.color)) ? text(p.color) : PROJECT_COLORS[0],
      description: storedDescription(p.description),
      items: (Array.isArray(p.items) ? p.items : []).filter((r): r is ItemRef => KINDS.includes(r?.kind) && typeof r.key === 'string'),
      docs: strings(p.docs),
      ...(titles.length ? { titles: Object.fromEntries(titles) } : {}),
      status,
      ...(text(p.projectId) ? { projectId: text(p.projectId) } : {}),
      ...(left.length ? { left } : {}),
      at: time(p.at) ?? 0
    })
  }
  return out
}

/** Every waiting one, and so many of the decided ones, the newest: the cards in old conversations show them. */
export const DECIDED_KEPT = 100

export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The fields of a project, in the order in which the other machine gets them. */
export const PROJECT_FIELDS = [
  'id', 'slug', 'name', 'color', 'description', 'folder', 'board', 'createdBy', 'createdAt', 'updatedAt', 'archived'
] as const satisfies readonly (keyof Project)[]

/** The fields of a project out of `v`; null when one is missing or would have to be corrected. */
export function readProject(v: unknown): Project | null {
  const p = loadProjects([v])[0]
  if (!p || PROJECT_FIELDS.some((f) => (v as Project)[f] !== p[f])) return null
  return Object.fromEntries(PROJECT_FIELDS.map((f) => [f, p[f]])) as unknown as Project
}

/** The oldest first; the same order on every machine. */
export const byAge = (a: Project, b: Project): number => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** So many deleted projects are remembered: far more than are deleted while the other machine is away. */
export const DELETED_KEPT = 200

export class ProjectStore extends EventEmitter {
  private raw: Raw
  private projects: Project[]
  private linkMap: Record<string, string | null>
  /** Those that were decided last are at the end. */
  private proposed: StoredProposal[]

  constructor(
    private readonly file: StateFile,
    private readonly o: { now?: () => number; newId?: () => string } = {}
  ) {
    super()
    const read = file.read<unknown>({})
    this.raw = read && typeof read === 'object' && !Array.isArray(read) ? (read as Raw) : {}
    // A broken value reads as empty; the file is only rewritten by the next change.
    this.projects = loadProjects(this.raw.projects)
    this.proposed = loadProposals(this.raw.proposals)
    this.linkMap = {}
    const links = this.raw.links
    if (links && typeof links === 'object' && !Array.isArray(links)) {
      for (const [k, v] of Object.entries(links as Record<string, unknown>)) {
        const kind = k.slice(0, Math.max(0, k.indexOf(':'))) as ProjectItemKind
        if (!KINDS.includes(kind)) continue
        if (typeof v === 'string' && this.projects.some((p) => p.id === v)) this.linkMap[k] = v
        else if (v === null && KEEPS_NULL.includes(kind)) this.linkMap[k] = null
      }
    }
  }

  enabled(): boolean {
    return this.raw.enabled !== false
  }

  /** Null: the owner has never used the switch. */
  enabledSetting(): boolean | null {
    return typeof this.raw.enabled === 'boolean' ? this.raw.enabled : null
  }

  setEnabled(on: boolean): void {
    this.save({ enabled: on })
  }

  /** The folders that the window kept for conversations are projects now. Of this machine only. */
  foldersImported(): boolean {
    return this.raw.foldersImported === true
  }

  /** As far as an import that is not finished has come: the project of each folder, by the folder's id. */
  folderProjects(): Map<string, string> {
    const { projects } = this.folderImport()
    return new Map(Object.entries(projects).filter(([, id]) => typeof id === 'string'))
  }

  /** The folder goes into a project that is there. */
  takeFolder(folder: string, projectId: string): void {
    this.save({ folderImport: this.withFolder(folder, projectId) })
  }

  /** Links what was in the folders. `done`: that was all of it, and it is never done again. In one write. */
  finishFolders(list: readonly { ref: ItemRef; projectId: string }[], done: boolean): void {
    this.save({ links: this.linked(list), ...(done ? { foldersImported: true, folderImport: null } : {}) })
  }

  private folderImport(): FolderImport {
    const v = this.raw.folderImport as Partial<FolderImport> | null | undefined
    const projects = v?.projects
    return { projects: projects && typeof projects === 'object' ? projects : {} }
  }

  private withFolder(folder: string, projectId: string): FolderImport {
    const now = this.folderImport()
    return { ...now, projects: { ...now.projects, [folder]: projectId } }
  }

  list(o: { archived?: boolean } = {}): Project[] {
    const archived = o.archived ?? false
    return this.projects.filter((p) => p.archived === archived).map((p) => ({ ...p }))
  }

  get(id: string): Project | null {
    const p = this.projects.find((x) => x.id === id)
    return p ? { ...p } : null
  }

  /**
   * `accepts`: the proposal that it is made from, and all that is to be moved into it. It is decided in the same write,
   * so that whatever happens, a proposal never gives two projects. `folder`: the old folder of conversations that it is
   * made from, kept in the same write for the same reason.
   */
  create(input: ProjectInput, createdBy: string | null, accepts?: { proposal: string; unmoved: string[] }, folder?: string): Project {
    const proposal = accepts && this.waitingProposal(accepts.proposal)
    const name = this.checkName(input.name)
    const color = this.checkColor(input.color ?? PROJECT_COLORS[this.projects.length % PROJECT_COLORS.length])
    const description = this.checkDescription(input.description ?? '')
    const slug = projectSlug(name, this.projects.map((p) => p.slug))
    const now = this.now()
    const p: Project = {
      id: this.o.newId?.() ?? `p_${randomBytes(6).toString('hex')}`,
      slug,
      name,
      color,
      description,
      folder: input.folder === undefined ? slug : this.checkFolder(input.folder),
      board: input.board ?? null,
      createdBy,
      createdAt: now,
      updatedAt: now,
      archived: false
    }
    this.save({
      projects: [...this.projects, p],
      ...(proposal ? { proposals: this.decided({ ...proposal, status: 'created', projectId: p.id, unmoved: accepts!.unmoved }) } : {}),
      ...(folder !== undefined ? { folderImport: this.withFolder(folder, p.id) } : {})
    })
    return { ...p }
  }

  update(id: string, patch: ProjectPatch): Project {
    const p = this.projects.find((x) => x.id === id)
    if (!p) throw new LocalizedError('projects.notFound')
    const next = { ...p }
    if (patch.name !== undefined) next.name = this.checkName(patch.name)
    if (patch.color !== undefined) next.color = this.checkColor(patch.color)
    if (patch.description !== undefined) next.description = this.checkDescription(patch.description)
    if (patch.folder !== undefined) next.folder = this.checkFolder(patch.folder)
    if (patch.board !== undefined) next.board = patch.board
    if (patch.archived !== undefined) next.archived = patch.archived
    next.updatedAt = this.now()
    this.save({ projects: this.projects.map((x) => (x.id === id ? next : x)) })
    return { ...next }
  }

  /**
   * A project as the other machine has it: its id, slug and times stay as they came. `jobs`: the keys of all its job
   * links; left out, the links stay.
   */
  put(p: Project, jobs?: readonly string[]): void {
    const links = jobs ? Object.fromEntries(Object.entries(this.linkMap).filter(([k, v]) => v !== p.id || !k.startsWith('job:'))) : this.linkMap
    for (const key of jobs ?? []) links[linkKey({ kind: 'job', key })] = p.id
    const here = this.projects.find((x) => x.id === p.id)
    const put = { ...here, ...p, name: storedName(p.name) || p.slug, description: storedDescription(p.description) }
    this.save({ projects: [...this.projects.filter((x) => x !== here), put].sort(byAge), links, deleted: this.deleted().filter((id) => id !== p.id) })
  }

  /** Removes the project and its links; what belonged to it is left alone. */
  remove(id: string): void {
    if (!this.projects.some((p) => p.id === id)) return
    this.save({
      projects: this.projects.filter((p) => p.id !== id),
      links: Object.fromEntries(Object.entries(this.linkMap).filter(([, v]) => v !== id)),
      deleted: [...this.deleted(), id].slice(-DELETED_KEPT)
    })
  }

  /** Whether it was deleted, and not lost with the file: the other machine then deletes it too. */
  wasDeleted(id: string): boolean {
    return this.deleted().includes(id)
  }

  /**
   * An item belongs to at most one project. `null` takes it out: for sessions and tasks that is remembered
   * (`linkState` null), for jobs and apps the link is just deleted.
   */
  link(ref: ItemRef, projectId: string | null): void {
    this.linkAll([{ ref, projectId }])
  }

  /** Several links as one change. */
  linkAll(list: readonly { ref: ItemRef; projectId: string | null }[]): void {
    const links = this.linked(list)
    if (list.length) this.save({ links })
  }

  private linked(list: readonly { ref: ItemRef; projectId: string | null }[]): Record<string, string | null> {
    const links = { ...this.linkMap }
    for (const { ref, projectId } of list) {
      if (projectId !== null && !this.projects.some((p) => p.id === projectId)) throw new LocalizedError('projects.notFound')
      if (projectId === null && !KEEPS_NULL.includes(ref.kind)) delete links[linkKey(ref)]
      else links[linkKey(ref)] = projectId
    }
    return links
  }

  /** undefined: never linked; null: taken out by the owner; else the project id. */
  linkState(ref: ItemRef): string | null | undefined {
    const v = this.linkMap[linkKey(ref)]
    return v === undefined ? undefined : v
  }

  projectOf(ref: ItemRef): string | null {
    return this.linkMap[linkKey(ref)] ?? null
  }

  links(projectId: string): ItemRef[] {
    return Object.entries(this.linkMap).filter(([, v]) => v === projectId).map(([k]) => refOf(k))
  }

  /** Every item of a kind with a link of its own; `projectId` null: taken out by the owner. */
  linksOf(kind: ProjectItemKind): { key: string; projectId: string | null }[] {
    return Object.entries(this.linkMap).filter(([k]) => k.startsWith(`${kind}:`)).map(([k, projectId]) => ({ key: refOf(k).key, projectId }))
  }

  /** Every task with a link of its own; `projectId` null: taken out of its board's project. */
  taskLinks(): { key: string; projectId: string | null }[] {
    return this.linksOf('task')
  }

  /** Sessions and jobs are keyed `<profile>/<id>`: a renamed profile keeps its links. */
  renameProfile(from: string, to: string): void {
    if (from === to) return
    const links = { ...this.linkMap }
    const renamed = (r: ItemRef): ItemRef => (this.isOf(linkKey(r), from) ? { kind: r.kind, key: `${to}/${r.key.slice(from.length + 1)}` } : r)
    for (const k of this.keysOf(from)) {
      links[linkKey(renamed(refOf(k)))] = links[k]
      delete links[k]
    }
    const proposals = this.proposed.map((p) => (p.profile === from ? { ...p, profile: to, items: p.items.map(renamed) } : p))
    if (this.keysOf(from).length || this.proposed.some((p) => p.profile === from)) this.save({ links, proposals })
  }

  /** The bot is gone: the links of its sessions and jobs, and its proposals, go with it. */
  dropProfile(profile: string): void {
    const gone = this.keysOf(profile)
    const proposals = this.proposed.filter((p) => p.profile !== profile)
    if (!gone.length && proposals.length === this.proposed.length) return
    this.save({ links: Object.fromEntries(Object.entries(this.linkMap).filter(([k]) => !gone.includes(k))), proposals })
  }

  // ---- proposals: on this machine only ----

  proposals(): ProjectProposal[] {
    return this.proposed.map(({ unmoved: _u, ...p }) => ({ ...p }))
  }

  /** It takes the place of the one that the same bot still has waiting under this name. */
  propose(input: ProjectProposal): ProjectProposal {
    const p = { ...input, name: this.checkName(input.name), description: this.checkDescription(input.description) }
    const replaces = (o: ProjectProposal): boolean => o.status === 'waiting' && o.profile === p.profile && sameName(o.name, p.name)
    const old = this.proposed.filter(replaces).map((o): StoredProposal => ({ ...o, status: 'replaced' }))
    this.save({ proposals: [...this.proposed.filter((o) => !replaces(o)), ...old, p] })
    return { ...p }
  }

  rejectProposal(id: string): ProjectProposal {
    const p: StoredProposal = { ...this.waitingProposal(id), status: 'rejected' }
    this.save({ proposals: this.decided(p) })
    return p
  }

  /** How far the approval is: what is still to be moved, and what more could not be. The owner may have dismissed some of the rest. */
  setMoved(id: string, unmoved: string[], newlyLeft: string[]): void {
    this.save({
      proposals: this.proposed.map((o) => {
        if (o.id !== id) return o
        const { unmoved: _u, left: old = [], ...p } = o
        const left = [...old, ...newlyLeft]
        return { ...p, ...(unmoved.length ? { unmoved } : {}), ...(left.length ? { left } : {}) }
      })
    })
  }

  /** The owner does not want to be told of it any more. */
  dismissLeft({ kind, key }: Pick<LeftItem, 'kind' | 'key'>): void {
    const what = kind === 'doc' ? key : `${kind}:${key}`
    // A document may have the name of an item.
    const isIt = (p: StoredProposal): boolean => !!p.left?.includes(what) && p.items.some((r) => linkKey(r) === what) === (kind !== 'doc')
    if (!this.proposed.some(isIt)) return
    this.save({
      proposals: this.proposed.map((o) => {
        if (!isIt(o)) return o
        const { left = [], ...p } = o
        const rest = left.filter((x) => x !== what)
        return { ...p, ...(rest.length ? { left: rest } : {}) }
      })
    })
  }

  private waitingProposal(id: string): StoredProposal {
    const p = this.proposed.find((x) => x.id === id)
    if (!p) throw new LocalizedError('projects.proposalNotFound')
    if (p.status !== 'waiting') throw new LocalizedError('projects.decided')
    return p
  }

  private decided(p: StoredProposal): StoredProposal[] {
    return [...this.proposed.filter((o) => o.id !== p.id), p]
  }

  /** The items are gone: their links, also a remembered "no project", go with them. */
  dropItems(refs: readonly ItemRef[]): void {
    const gone = refs.map(linkKey).filter((k) => this.linkMap[k] !== undefined)
    if (gone.length) this.save({ links: Object.fromEntries(Object.entries(this.linkMap).filter(([k]) => !gone.includes(k))) })
  }

  private keysOf(profile: string): string[] {
    return Object.keys(this.linkMap).filter((k) => this.isOf(k, profile))
  }

  private isOf(key: string, profile: string): boolean {
    return key.startsWith(`session:${profile}/`) || key.startsWith(`job:${profile}/`)
  }

  private deleted(): string[] {
    return Array.isArray(this.raw.deleted) ? this.raw.deleted.filter((x): x is string => typeof x === 'string') : []
  }

  private now(): number {
    return (this.o.now ?? Date.now)()
  }

  /** The file first: when it cannot be written, the memory stays as it was and nobody is told of a change. */
  private save(change: { enabled?: boolean; projects?: Project[]; links?: Record<string, string | null>; deleted?: string[]; proposals?: StoredProposal[]; foldersImported?: true; folderImport?: FolderImport | null }): void {
    if (this.file.isHeldBack()) throw new LocalizedError('projects.moving')
    const projects = change.projects ?? this.projects
    const links = change.links ?? this.linkMap
    const old = (change.proposals ?? []).filter((p) => p.status !== 'waiting').slice(0, -DECIDED_KEPT)
    const proposals = change.proposals?.filter((p) => !old.includes(p)) ?? this.proposed
    const raw: Raw = { ...this.raw, v: 1, enabled: change.enabled ?? this.raw.enabled, projects, links, deleted: change.deleted ?? this.raw.deleted, ...(change.proposals ? { proposals } : {}), ...(change.foldersImported ? { foldersImported: true } : {}), ...(change.folderImport ? { folderImport: change.folderImport } : {}) }
    if (change.folderImport === null) delete raw.folderImport
    this.file.write(raw)
    this.raw = raw
    this.projects = projects
    this.linkMap = links
    this.proposed = proposals
    this.emit('changed')
  }

  private checkName(v: string): string {
    const name = cleanProjectName(v)
    if (!name || name.length > PROJECT_LIMITS.name) throw new LocalizedError('projects.nameInvalid', { max: PROJECT_LIMITS.name })
    return name
  }

  private checkColor(v: string): string {
    if (!PROJECT_COLORS.includes(v)) throw new LocalizedError('projects.colorInvalid')
    return v
  }

  private checkDescription(v: string): string {
    const description = cleanProjectDescription(v)
    if (typeof v !== 'string' || description.length > PROJECT_LIMITS.description) {
      throw new LocalizedError('projects.descriptionTooLong', { max: PROJECT_LIMITS.description })
    }
    return description
  }

  private checkFolder(v: string): string {
    const folder = cleanFolder(v)
    if (folder === null) throw new LocalizedError('projects.folderInvalid')
    return folder
  }
}
