import type { PublishedAppView } from './apps'
import type { SessionListItem } from './chat'
import type { CronJob } from './cron'
import type { DocEntry } from './docs'
import type { TaskCard } from './home'
import { stripMediaNote } from './media'
import { stripQuestionNote } from './question-note'

export type ProjectItemKind = 'session' | 'job' | 'app' | 'task'

export interface Project {
  id: string
  slug: string
  name: string
  color: string
  description: string
  /** Relative to the documents root; the slug by default. */
  folder: string
  board: string | null
  createdBy: string | null
  createdAt: number
  updatedAt: number
  archived: boolean
}

export interface ProjectInput {
  name: string
  color?: string
  description?: string
  folder?: string
  board?: string | null
}

/** One item: session/job `<profile>/<id>`, app `<slug>`, task `<board>/<id>`. */
export interface ItemRef {
  kind: ProjectItemKind
  key: string
}

export type ProjectPatch = Partial<ProjectInput> & { archived?: boolean }

/** A bot's suggestion of a project: nothing exists until the owner accepts it. */
export interface ProjectProposal {
  id: string
  profile: string
  session: string | null
  name: string
  color: string
  description: string
  items: ItemRef[]
  docs: string[]
  /** Only in the state, of a waiting one: by the paths in `docs`. */
  docsNow?: DocsNow
  /** Of the tasks in `items`, by their key, as they were when it was proposed; in the state also of the conversation. */
  titles?: Record<string, string>
  status: 'waiting' | 'created' | 'rejected' | 'replaced'
  projectId?: string
  /** What could not be moved into the created project: the path of a document as in `docs`, an item as `<kind>:<key>`. */
  left?: string[]
  at: number
}

/** What stands at the path of a proposed document now. `gone`: nothing that could be moved from the documents folder. */
export interface DocNow {
  kind: 'file' | 'folder' | 'gone'
  /** Of a folder: its files on every level, without hidden ones; at most `DOC_FILES_MAX`. */
  files?: number
  /** There are more than `DOC_FILES_MAX`. */
  more?: boolean
  /** Of a folder: there are hidden files too, which would move with it. */
  hidden?: boolean
  /** It could not be read, or not in time: it may be a folder of any size. The others are absent then. */
  unread?: boolean
}
export type DocsNow = Record<string, DocNow>

export const DOC_FILES_MAX = 500

/** More would be moved than was `seen`. What was not said to be a folder was seen as a document. */
export function isMoreThan(now: DocNow, seen: DocNow = { kind: 'file' }): boolean {
  // With `unread` the owner saw that it is not known what is there.
  if (now.kind === 'gone' || seen.unread) return false
  if (now.kind !== seen.kind) return true
  if (now.kind === 'file') return false
  if (now.unread || (now.hidden && !seen.hidden)) return true
  if (seen.more && seen.files === DOC_FILES_MAX) return false
  return now.more === true || (now.files ?? 0) > (seen.files ?? 0)
}

/**
 * The owner's answer to a proposal. `input`: what they changed in it. `seen`: what they were shown at the paths of the
 * documents; when more would go in now, the approval is refused.
 */
export type ProjectDecision = { create: true; input?: Partial<ProjectInput>; seen?: DocsNow } | { create: false }

/** An approval that changes nothing in the proposal: two of them at once are the same one. */
export const isPlainApproval = (d: ProjectDecision): boolean => d.create && !Object.keys(d.input ?? {}).length

/** What an approved proposal could not move, while it is in no project. `doc`: its path under the documents folder. */
export interface LeftItem {
  kind: ProjectItemKind | 'doc'
  key: string
  /** Null: it cannot be read now. */
  title: string | null
}

export interface ProjectTaskInput {
  title: string
  body?: string
  /** A bot, by its profile name; left out: nobody. */
  assignee?: string
}

export type ProjectSource = 'sessions' | 'docs' | 'tasks' | 'jobs' | 'apps'

export interface ProjectView extends Project {
  counts: Record<ProjectSource, number>
  /** Open inbox items of the project that need the owner. */
  waiting: number
  /** Unix ms of the newest conversation, document, job run or app; null: nothing yet. */
  lastActivity: number | null
}

export interface ProjectsState {
  enabled: boolean
  /** Archived ones too; empty while the feature is off. */
  projects: ProjectView[]
  proposals: ProjectProposal[]
  /** Absent: nothing was left out. */
  left?: LeftItem[]
  /** The project of every conversation that is known to have one, by `<profile>/<id>`, under each id it has had; null: it was taken out. */
  sessions: Record<string, string | null>
  /** The project of every task, job and app with a link of its own, by its key; null: the task was taken out of its board's. */
  tasks?: Record<string, string | null>
  jobs?: Record<string, string | null>
  apps?: Record<string, string | null>
  /** What could not be read, so that one without a link may still belong somewhere. Absent: all was read. */
  failed?: ProjectSource[]
  /** The old folders of conversations have become projects on this machine (`projectsImportFolders`). */
  foldersImported: boolean
  /**
   * The bots are told the project of their conversation: the engine is the app's own and its core pack has the projects
   * plugin. Without it everything else of projects works, but nothing may say that a bot knows its project.
   */
  projectContext: boolean
}

/** The folders that conversations had before there were projects, as the window has kept them. */
export interface FolderState {
  folders: { id: string; name: string }[]
  /** By the id of the conversation. */
  members: Record<string, { folder: string; title: string; profile: string }>
}

/** What is whole of a stored value; anything else is no folders. */
export function readFolderState(v: unknown): FolderState {
  const raw = (v && typeof v === 'object' ? v : {}) as { folders?: unknown; members?: unknown }
  const folders = (Array.isArray(raw.folders) ? raw.folders : [])
    .filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string')
    .map((f) => ({ id: f.id as string, name: f.name as string }))
  const ids = new Set(folders.map((f) => f.id))
  const members: FolderState['members'] = {}
  for (const [id, m] of Object.entries(raw.members && typeof raw.members === 'object' ? (raw.members as Record<string, Partial<FolderState['members'][string]> | null>) : {})) {
    if (m?.folder && ids.has(m.folder)) members[id] = { folder: m.folder, title: String(m.title ?? ''), profile: typeof m.profile === 'string' && m.profile ? m.profile : 'default' }
  }
  return { folders, members }
}

/** A card with the board it is on. */
export interface TaskRow extends TaskCard {
  board: string
}

export interface ProjectItems {
  sessions: SessionListItem[]
  docs: DocEntry[]
  tasks: TaskRow[]
  jobs: CronJob[]
  apps: PublishedAppView[]
  /** The sources that could not be read (fully): their list may be short. */
  failed: ProjectSource[]
}

export const PROJECT_COLORS: readonly string[] = ['#126fd4', '#b3261e', '#5b5bd6', '#2f7d4f', '#8a5a00', '#9a3a9a', '#4a4a4a']

export const PROJECT_LIMITS = { name: 60, description: 4000 } as const

// Three to six tag letters between the black flag and the end tag make the flag of England, Scotland or Wales.
const TAG_FLAG = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,6}\u{E007F}/u
const FORMAT = new RegExp(`${TAG_FLAG.source}|[\\p{Cc}\\p{Cf}]`, 'gu')
const EMOJI_BEFORE = /\p{Extended_Pictographic}[\u{FE0F}\p{Emoji_Modifier}]?$/u
const EMOJI_AFTER = /^\p{Extended_Pictographic}/u
const LETTER_BEFORE = /[\p{L}\p{M}]$/u
const LETTER_AFTER = /^[\p{L}\p{M}]/u

// Control and format characters go, but not those that a flag, an emoji of several parts or a word is written with.
// `mark`: what is put in their place.
const unseen = (text: string, mark: (c: string) => string = () => ''): string =>
  text.replace(FORMAT, (c, at: number) => {
    if (c === '\n' || c === '\t' || c.length > 2) return c
    if (c !== '‌' && c !== '‍') return mark(c)
    const before = text.slice(Math.max(0, at - 4), at)
    const after = text.slice(at + 1, at + 3)
    const kept = (LETTER_BEFORE.test(before) && LETTER_AFTER.test(after)) || (c === '‍' && EMOJI_BEFORE.test(before) && EMOJI_AFTER.test(after))
    return kept ? c : mark(c)
  })

// What `unseen` leaves: ends of lines, letters that are blank, and the mark for an emoji where there is none.
const BLANK = /[\n\t\u2028\u2029]|(?![\u200c\u200d\ufe0e\ufe0f\u{E0000}-\u{E007F}])\p{Default_Ignorable_Code_Point}|(?<!\p{Emoji})[\ufe0e\ufe0f]/gu

/** A path or title as it is shown: what cannot be seen in it, or turns the text round, stands as its code. Never use it as a path. */
export function visibleText(text: string): string {
  const code = (c: string): string => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`
  return unseen(text, code).replace(BLANK, code)
}

/** A name on one line, without characters that cannot be seen; '' when nothing would be seen of it. */
export function cleanProjectName(v: unknown): string {
  const name = unseen((typeof v === 'string' ? v : '').replace(/\s+/g, ' ')).replace(/ +/g, ' ').trim()
  return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(name) ? name : ''
}

/** New lines and tabs stay. */
export function cleanProjectDescription(v: unknown): string {
  return unseen((typeof v === 'string' ? v : '').replace(/\r\n?/g, '\n'))
}

/** A folder-safe name: lowercase ASCII, hyphens, never empty, never one of `taken` (a numeric suffix then). */
export function projectSlug(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'projekt'
  if (!taken.includes(base)) return base
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`
}

/** What a bot's context depends on: changes with name, description, folder and board only (FNV-1a, 32 bit). */
export function projectRev(p: Project): string {
  const text = JSON.stringify([p.name, p.description, p.folder, p.board])
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// The text that the engine's project plugin adds to a user message (engine/plugins/nisso_projects/context.py): a block
// with both attributes, at the end, after a blank line (or alone). The owner's own text that only mentions the tag is not that.
const NOTE_CLOSE = '</nisso-project>'
const NOTE_OPEN = /<nisso-project id="[^"]*" rev="[^"]*">/y
const NOTE_START = '<nisso-project id="'
// A cut shorter than this could be the owner's own "<nisso-" text.
const NOTE_MIN_CUT = '<nisso-'.length

/**
 * The text without the project blocks at its end (several may follow each other). `cut`: also a block that a preview
 * cut off, even in the middle of its opening tag. The engine's preview turns new lines into spaces and ends a cut one
 * with "...", so a block is then also told by any white space before it.
 */
export function stripProjectNote(text: string, cut = false): string {
  let out = text
  for (;;) {
    let trimmed = out.trimEnd()
    const boundary = cut ? /(^|\s)$/ : /(^|\n\n)$/
    let at = -1
    if (trimmed.endsWith(NOTE_CLOSE)) {
      at = trimmed.lastIndexOf(NOTE_START, trimmed.length - NOTE_CLOSE.length)
      if (at >= 0) {
        NOTE_OPEN.lastIndex = at
        if (!NOTE_OPEN.test(trimmed)) at = -1
      }
    } else if (cut) {
      if (trimmed.endsWith('...')) trimmed = trimmed.slice(0, -3).trimEnd()
      else if (trimmed.endsWith('\u2026')) trimmed = trimmed.slice(0, -1).trimEnd()
      // Cut in the body or in the closing tag: the last opening tag is whole. Cut in the opening tag: what is left of it.
      const start = trimmed.lastIndexOf(NOTE_START)
      if (start >= 0 && !trimmed.includes(NOTE_CLOSE, start)) {
        NOTE_OPEN.lastIndex = start
        if (NOTE_OPEN.test(trimmed) || !trimmed.includes('>', start)) at = start
      } else if (start < 0) {
        const lt = trimmed.lastIndexOf('<')
        if (lt >= 0 && trimmed.length - lt >= NOTE_MIN_CUT && NOTE_START.startsWith(trimmed.slice(lt))) at = lt
      }
    }
    if (at < 0 || !boundary.test(trimmed.slice(0, at))) return out
    out = trimmed.slice(0, at).trimEnd()
  }
}

/** The notes the app hides in a user message: the project's text, the media note before it, then those about a question. */
export const stripNotes = (text: string, cut = false): string => stripQuestionNote(stripMediaNote(stripProjectNote(text, cut)), cut)

/**
 * A user message's content (a string, or parts) without the project text. A text part that held only that disappears,
 * so no empty bubble is left; anything else stays as it was.
 */
export function stripProjectParts(content: unknown): unknown {
  if (typeof content === 'string') return stripProjectNote(content)
  if (!Array.isArray(content)) return content
  const out: unknown[] = []
  for (const x of content) {
    const text = typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string' ? (x as { text: string }).text : null
    // Loose on purpose: the engine's part types are 'text' and 'input_text'.
    const isText = typeof x === 'string' || (text !== null && /text/.test(String((x as { type?: unknown }).type ?? 'text')))
    if (!isText || text === null) { out.push(x); continue }
    const clean = stripProjectNote(text)
    if (clean === text) out.push(x)
    else if (clean.trim()) out.push(typeof x === 'string' ? clean : { ...(x as object), text: clean })
  }
  return out
}
