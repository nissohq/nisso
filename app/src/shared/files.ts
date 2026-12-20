export interface DirEntry {
  name: string
  path: string
  isDir: boolean
  size?: number
  mtime?: number
  hidden: boolean
  /** Hungarian error text for entries that cannot be read (e.g. a symlink loop). */
  error?: string
}

export type FileKind = 'text' | 'markdown' | 'image' | 'pdf' | 'html' | 'binary'

export interface FileContent {
  path: string
  kind: FileKind
  mime: string
  size: number
  text?: string
  truncated?: boolean
  dataUrl?: string
  language?: string
  error?: string
}

export interface Place {
  label: string
  path: string
  /** Over the phone's bridge only: a document folder, where the phone may write. Absent on the Mac's own window. */
  docs?: boolean
}
