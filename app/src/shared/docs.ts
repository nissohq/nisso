// Documents (the Files page's successor): types shared by main, preload and renderer. No Node imports.
import type { DirEntry, Place } from './files'
import { encodeError } from './i18n/errors'

/** Who changed a document: 'Te' (the user in this app) or a bot profile name. */
export type DocAuthor = string
export const USER_AUTHOR = 'Te'

/** A listed entry plus what the Documents list shows for it. */
export interface DocEntry extends DirEntry {
  /** Markdown: the front matter / first-heading title (else the file name without extension). */
  title?: string
  /** Markdown: the front matter `icon` (an emoji). */
  icon?: string
  /** Markdown: the front matter `cover` (a gradient name or a relative image path). */
  cover?: string
  /** "1,240 words", "312 rows", "4 items", "12 images", "84 KB". */
  sizeLabel?: string
  /** Last known author (history), else undefined. */
  author?: DocAuthor
  /** A bot currently editing it (presence), else undefined. */
  editing?: string
}

export interface DocListing {
  entries: DocEntry[]
  error?: string
  truncated?: boolean
}

export interface DocVersion {
  id: string
  /** Epoch ms. */
  at: number
  author: DocAuthor
  /** 'stash': the user's unsaved text, set aside when a conflict was raised (never the file's content). */
  kind: 'create' | 'edit' | 'restore' | 'merge' | 'stash'
  summary: string
}

/** A document opened for editing: its text and the hash every save is checked against. */
export interface DocFile {
  path: string
  text: string
  hash: string
  mtime: number
  /** The bot editing it right now, if any. */
  editing?: string
  error?: string
  /** The file cannot be saved back without loss (not UTF-8): shown, never written. `notice` says why. */
  readOnly?: boolean
  notice?: string
}

/** Banner of a document opened read-only because its bytes are not UTF-8. */
export const NOT_UTF8 = encodeError('docs.notUtf8')

export type DocWriteResult =
  | { ok: true; hash: string; mtime: number }
  | { ok: false; conflict: { text: string; hash: string; author?: DocAuthor; at: number } }

/** Pushed when an open document changes on disk (not by this app's own save). */
export interface DocChange {
  path: string
  text: string
  hash: string
  at: number
  author?: DocAuthor
  /**
   * Set when the open document left its place: its new path (moved or renamed by the app), or null when it is gone
   * (in the Trash, or moved or deleted by another program). `text` and `hash` are empty then.
   */
  movedTo?: string | null
}

export interface DocPresence {
  path: string
  bot: string | null
}

export interface DocLinkRef {
  path: string
  title: string
  /** Folder relative to the place root (for the second line). */
  sub: string
  exists: boolean
  kind: 'doc' | 'image' | 'file'
  /** A document's front matter icon. */
  icon?: string
}

export interface DocLinks {
  incoming: DocLinkRef[]
  outgoing: DocLinkRef[]
}

export interface DocsPrefs {
  favorites: string[]
}

export const DOC_EXT = /\.(md|markdown)$/i
export const isDocPath = (p: string): boolean => DOC_EXT.test(p)

/** The label of the documents folder an old install was migrated with ("Documents" in Hungarian; it is in the user's
 * prefs.json, so it stays). The Documents page opens on it. */
export const DOCS_PLACE_LABEL = 'Dokumentumok'

/** The phone's drafts are kept under this key prefix plus the document's path (the page's storage). */
export const DRAFT_PREFIX = 'nisso.draft.'

/** `p` is `root` or inside it. */
export const within = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`)

/** The place holding `path` (the deepest one). */
export function placeOf(places: Place[], path: string): Place | null {
  return places.filter((p) => within(path, p.path)).sort((a, b) => b.path.length - a.path.length)[0] ?? null
}

/**
 * Whether the phone may write there: inside a place the bridge marks as a document folder, and not that folder itself.
 * Places with no mark (an older Mac) offer everything, as before.
 */
export function phoneMayWrite(places: Place[], p: string): boolean {
  const marked = places.filter((pl) => typeof pl.docs === 'boolean')
  if (!marked.length) return true
  const roots = marked.filter((pl) => pl.docs).map((pl) => pl.path)
  return roots.some((r) => p !== r && within(p, r)) && !roots.some((r) => r !== p && within(r, p))
}

/** The printable page of a document (its body already HTML). */
export function printableDoc(title: string, icon: string | undefined, body: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:15px/1.7 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;color:#111}h1{font-size:30px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px}img{max-width:100%}pre{background:#f4f4f4;padding:10px}</style></head><body><h1>${esc(icon ? icon + ' ' : '')}${esc(title)}</h1>${body}</body></html>`
}

// ---- what the editors offer (the desktop's and the phones') ----

/** The icons a document can be given. */
export const DOC_EMOJIS = ['🎯', '📌', '📈', '📊', '🗂️', '📝', '💡', '🚀', '✅', '📣', '🧭', '🏷️', '💰', '🛠️', '📅', '🔒', '🌱', '⭐', '📦', '🧾']

/** The cover gradients by name (front matter `cover: <name>`), in the order they are offered. */
export const DOC_COVERS = ['blue', 'green', 'rose', 'night', 'gold', 'lilac'] as const
export type DocCover = (typeof DOC_COVERS)[number]

/** A table's actions, by the editor's names for them. */
export const TABLE_ACTIONS = ['rowAbove', 'rowBelow', 'colLeft', 'colRight', 'deleteRow', 'deleteCol', 'deleteTable'] as const

/** The phone's heading button goes 1 → 2 → 3 → text: the command for the next step. */
export function nextHeading(marks: string[]): string {
  if (marks.includes('heading1')) return 'heading2'
  if (marks.includes('heading2')) return 'heading3'
  if (marks.includes('heading3')) return 'block:text'
  return 'heading1'
}
