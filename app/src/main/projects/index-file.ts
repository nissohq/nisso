import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectItemKind } from '../../shared/projects'
import { StateFile } from '../state-file'
import type { ProjectStore } from './store'

/**
 * What the engine's `nisso_projects` plugin knows of the projects, in the root engine home. Keys are `<profile>/<id>`,
 * of tasks `<board>/<id>`. An empty session or task link: taken out, so nothing falls back to the parent conversation or
 * to the task's board.
 */
export interface ProjectIndex {
  v: 1
  enabled: boolean
  projects: Record<string, { name: string; description: string; folder: string | null; board: string | null; rev: string }>
  sessions: Record<string, string>
  jobs: Record<string, string>
  tasks: Record<string, string>
  boards: Record<string, string>
}

/** A job that a bot made. `project`: the one the plugin saw; only it can tell that of a task's or a sub-agent's conversation. */
export interface ProjectEvent {
  profile: string
  job: string
  session: string
  project?: string
  /** When the engine was first asked for its project in vain (unix ms). */
  since?: number
}

/** Both names are also in `engine/plugins/nisso_projects/context.py`. */
export const INDEX_FILE = 'nisso-projects-index.json'
export const EVENTS_FILE = 'nisso-projects-events.jsonl'

/** The bots can write into this folder too, so a file is never larger, or anything else, than the app takes. */
const MAX_INDEX = 64 * 1024 * 1024
const MAX_EVENTS = 256 * 1024
const KEEP_MS = 86_400_000
const KEEP_EVENTS = 200
/** Never through a link, and never waiting for the other end of a pipe. */
const SAFELY = constants.O_NOFOLLOW | constants.O_NONBLOCK

/** The first `max` bytes of a regular file; null for anything else that has its name. */
function readRegular(path: string, max: number): { text: string; cut: boolean } | null {
  if (!lstatSync(path).isFile()) return null
  const fd = openSync(path, constants.O_RDONLY | SAFELY)
  try {
    if (!fstatSync(fd).isFile()) return null
    const buffer = Buffer.alloc(Math.min(max, fstatSync(fd).size))
    let n = 0
    for (let got = -1; got !== 0 && n < buffer.length; n += got) got = readSync(fd, buffer, n, buffer.length - n, null)
    return { text: buffer.toString('utf8', 0, n), cut: fstatSync(fd).size > max }
  } finally {
    closeSync(fd)
  }
}

function append(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | SAFELY, 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

/** Frees the name of something that is not the app's. Only the entry itself goes: a folder with something in it is put aside. */
function discard(path: string): void {
  console.error('[projects] not a file, so it is not read:', path)
  if (!lstatSync(path).isDirectory()) return unlinkSync(path)
  try {
    rmdirSync(path)
  } catch {
    renameSync(path, `${path}.${Date.now()}.aside`)
  }
}

function buildIndex(store: ProjectStore, docsRoot: string | null): ProjectIndex | { v: 1; enabled: false } {
  if (!store.enabled()) return { v: 1, enabled: false }
  const active = store.list()
  const projects: ProjectIndex['projects'] = {}
  const boards: ProjectIndex['boards'] = {}
  for (const p of active) {
    const told = { name: p.name, description: p.description, folder: docsRoot && join(docsRoot, p.folder), board: p.board }
    // A bot is told again when this changes, so it is made of nothing else.
    projects[p.id] = { ...told, rev: createHash('sha256').update(JSON.stringify(Object.values(told))).digest('hex').slice(0, 12) }
    if (p.board) boards[p.board] = p.id
  }
  const links = (kind: ProjectItemKind): Record<string, string> =>
    Object.fromEntries(store.linksOf(kind).map(({ key, projectId }) => [key, projectId && projects[projectId] ? projectId : '']))
  const jobs = Object.fromEntries(Object.entries(links('job')).filter(([, id]) => id))
  return { v: 1, enabled: true, projects, sessions: links('session'), jobs, tasks: links('task'), boards }
}

/** Nothing is written when the file is right already, or when the engine has no home yet: its installer makes that. */
export function writeProjectIndex(home: string, store: ProjectStore, docsRoot: string | null): void {
  if (!existsSync(home)) return
  const path = join(home, INDEX_FILE)
  const index = buildIndex(store, docsRoot)
  let now: string | null = null
  try {
    now = readRegular(path, MAX_INDEX)?.text ?? null
  } catch {
    // Missing or unreadable: written below.
  }
  if (now !== JSON.stringify(index)) new StateFile(path).write(index, 0o600)
}

function parseEvent(line: string): ProjectEvent | null {
  try {
    const { profile, job, session, project, since } = JSON.parse(line) as Record<string, unknown>
    if (typeof profile !== 'string' || typeof job !== 'string' || typeof session !== 'string') return null
    return { profile, job, session, ...(typeof project === 'string' ? { project } : {}), ...(typeof since === 'number' ? { since } : {}) }
  } catch {
    return null
  }
}

/** Whether something has this name, also a link that leads nowhere. */
const isThere = (path: string): boolean => !!lstatSync(path, { throwIfNoEntry: false })

/** The events since the last call. The file is moved away first, so that what a bot adds meanwhile waits in a new one. */
export function drainProjectEvents(home: string): ProjectEvent[] {
  const file = join(home, EVENTS_FILE)
  const taken = `${file}.taken`
  const take = (): ProjectEvent[] => {
    if (!isThere(taken)) return []
    const read = readRegular(taken, MAX_EVENTS)
    if (!read) {
      discard(taken)
      return []
    }
    const lines = read.text.split('\n')
    const half = lines.pop()
    unlinkSync(taken)
    try {
      if (half && !read.cut) append(file, half)
    } catch (e) {
      console.error('[projects] half a note is lost', e instanceof Error ? e.message : e)
    }
    return lines.map(parseEvent).filter((e) => e !== null)
  }
  // Left by an app that was stopped in the middle.
  const before = take()
  try {
    if (!isThere(file)) return before
    if (!lstatSync(file).isFile()) {
      discard(file)
      return before
    }
    renameSync(file, taken)
    return [...before, ...take()]
  } catch (e) {
    // Those from before are no longer on the disk. The new ones are, and wait there.
    console.error('[projects] the notes of the bots could not be read', e instanceof Error ? e.message : e)
    return before
  }
}

/** Puts events back for the next drain: the newest ones, and none for longer than a day. */
export function keepProjectEvents(home: string, events: ProjectEvent[], now = Date.now()): void {
  const kept = events.map((e) => ({ ...e, since: Math.min(e.since ?? now, now) })).filter((e) => now - e.since <= KEEP_MS)
  if (kept.length) append(join(home, EVENTS_FILE), kept.slice(-KEEP_EVENTS).map((e) => `\n${JSON.stringify(e)}\n`).join(''))
}
