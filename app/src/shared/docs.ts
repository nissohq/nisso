// Documents (the Files page's successor): types shared by main, preload and renderer. No Node imports.
import type { DirEntry } from './files'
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
