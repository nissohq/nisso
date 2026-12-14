import { open, lstat, readdir, readFile as fsReadFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import type { DirEntry, FileContent, FileKind, Place } from '../../shared/files'
import type { DocumentRoot } from '../../shared/admin'
import { tMain } from '../i18n'
import { intlTag } from '../../shared/i18n/lang'
import { currentLanguage } from '../prefs'
import { isSensitive, SENSITIVE_MESSAGE, underAny } from './sensitive'
import { encodeError } from '../../shared/i18n/errors'

const MAX_TEXT = 2 * 1024 * 1024
const MAX_IMAGE = 25 * 1024 * 1024
const MAX_PDF = 100 * 1024 * 1024
const SNIFF = 8 * 1024

/** The only types opened with their default app: documents, images, audio and video. Left out on purpose: whatever an
 * app may run or that points elsewhere (code, html, svg, macro documents, archives, disk images, shortcuts). */
const OPEN_EXT = new Set([
  '.pdf', '.txt', '.md', '.markdown', '.rtf', '.csv', '.tsv', '.log', '.epub',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.pages', '.numbers',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.heif', '.avif', '.tif', '.tiff',
  '.mp3', '.m4a', '.aac', '.wav', '.aif', '.aiff', '.flac', '.ogg', '.opus',
  '.mp4', '.m4v', '.mov', '.avi', '.mkv', '.webm', '.mpg', '.mpeg'
])
const MAX_ENTRIES = 5000
const BATCH = 32
export const EXEC_MESSAGE = encodeError('files.revealed')

const NOISE = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build', '.cache', '.turbo', 'target', '.DS_Store'
])

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', heic: 'image/heic'
}

// extension (or whole lowercase name) -> shiki language
const LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', css: 'css', scss: 'scss',
  sql: 'sql', sh: 'bash', zsh: 'bash', txt: 'text', log: 'text', csv: 'text', xml: 'xml',
  ini: 'ini', conf: 'ini', dockerfile: 'docker', makefile: 'make',
  md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html'
}
const TEXT_EXT = new Set(Object.keys(LANG).filter((k) => k !== 'md' && k !== 'markdown' && k !== 'html' && k !== 'htm'))

function errorText(e: unknown): string {
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'EACCES':
    case 'EPERM':
      return encodeError('common.noPermission')
    case 'ENOENT':
      return encodeError('common.notFound')
    case 'ENOTDIR':
      return encodeError('files.notFolder')
    default:
      return encodeError('files.unreadable')
  }
}

/** Lowercase extension key: "a.ts" -> "ts", "Dockerfile" -> "dockerfile". */
function extKey(path: string): string {
  const name = basename(path).toLowerCase()
  if (name === 'dockerfile' || name === 'makefile') return name
  return extname(name).slice(1)
}

export interface FsOptions {
  /** Extra directories never read or opened (main: the app's own userData). Read on every check. */
  sensitiveDirs?: () => readonly string[]
  /** The user's document folders (prefs), in order. Read on every places() call. */
  documentRoots?: () => readonly DocumentRoot[]
}

export function createFsService(home: string = homedir(), opts: FsOptions = {}) {
  const norm = (p: string): string => {
    const s = String(p ?? '')
    if (s === '~') return resolve(home)
    if (s.startsWith('~/')) return resolve(home, s.slice(2))
    return resolve(s)
  }

  let realHomeP: Promise<string> | undefined
  const realHome = (): Promise<string> => (realHomeP ??= realpath(home).catch(() => resolve(home)))
  const empty = (p: unknown): boolean => String(p ?? '').trim() === ''

  // The extra dirs both as given and resolved (a symlinked path reaches them through its real path).
  const realDirs = new Map<string, Promise<string>>()
  const extraDirs = async (): Promise<string[]> => {
    const dirs = (opts.sensitiveDirs?.() ?? []).filter((d) => d.trim() !== '')
    const real = await Promise.all(
      dirs.map((d) => {
        let r = realDirs.get(d)
        if (!r) realDirs.set(d, (r = realpath(d).catch(() => resolve(d))))
        return r
      })
    )
    return [...dirs, ...real]
  }

  async function refused(abs: string): Promise<boolean> {
    const rh = await realHome()
    const extra = await extraDirs()
    if (isSensitive(abs, home, extra) || isSensitive(abs, rh, extra)) return true
    try {
      const real = await realpath(abs)
      return isSensitive(real, rh, extra) || isSensitive(real, home, extra)
    } catch {
      return false
    }
  }

  async function listDir(path: string, showHidden: boolean): Promise<{ entries: DirEntry[]; error?: string; truncated?: boolean }> {
    if (empty(path)) return { entries: [], error: encodeError('common.notFound') }
    const dir = norm(path)
    // The app's own data is not even listed; of other sensitive folders only the names show.
    const own = await extraDirs()
    if (underAny(dir, own) || underAny(await realpath(dir).catch(() => dir), own)) return { entries: [], error: SENSITIVE_MESSAGE }
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (e) {
      return { entries: [], error: errorText(e) }
    }
    if (!showHidden) names = names.filter((n) => !n.startsWith('.') && !NOISE.has(n))
    const truncated = names.length > MAX_ENTRIES
    if (truncated) names = names.slice(0, MAX_ENTRIES)
    const one = async (name: string): Promise<DirEntry> => {
      const hidden = name.startsWith('.') || NOISE.has(name)
      const p = join(dir, name)
      try {
        const l = await lstat(p)
        let isDir = l.isDirectory()
        let size: number | undefined = l.size
        let mtime = l.mtimeMs
        if (l.isSymbolicLink()) {
          try {
            const s = await stat(p)
            isDir = s.isDirectory()
            size = s.size
            mtime = s.mtimeMs
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ELOOP') return { name, path: p, isDir: false, hidden, error: encodeError('files.unreadable') }
            isDir = false // dangling link
          }
        }
        return { name, path: p, isDir, size: isDir ? undefined : size, mtime, hidden }
      } catch (e) {
        return { name, path: p, isDir: false, hidden, error: errorText(e) }
      }
    }
    const entries: DirEntry[] = []
    for (let i = 0; i < names.length; i += BATCH) entries.push(...(await Promise.all(names.slice(i, i + BATCH).map(one))))
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, intlTag(currentLanguage()), { numeric: true }))
    return truncated ? { entries, truncated } : { entries }
  }

  async function readFile(path: string): Promise<FileContent> {
    const abs = norm(path)
    const base = { path: abs, size: 0 }
    if (empty(path)) return { ...base, kind: 'binary', mime: 'application/octet-stream', error: encodeError('common.notFound') }
    if (await refused(abs)) return { ...base, kind: 'binary', mime: 'application/octet-stream', error: SENSITIVE_MESSAGE }
    let size: number
    try {
      const s = await stat(abs)
      if (!s.isFile()) return { ...base, kind: 'binary', mime: 'application/octet-stream', error: encodeError('files.unreadable') }
      size = s.size
    } catch (e) {
      return { ...base, kind: 'binary', mime: 'application/octet-stream', error: errorText(e) }
    }
    const key = extKey(abs)
    const language = LANG[key] ?? 'text'
    try {
      if (IMAGE_MIME[key]) {
        const mime = IMAGE_MIME[key]
        if (size > MAX_IMAGE) return { path: abs, kind: 'image', mime, size, error: encodeError('files.tooLarge') }
        const buf = await fsReadFile(abs)
        return { path: abs, kind: 'image', mime, size, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
      }
      if (key === 'pdf') {
        const mime = 'application/pdf'
        if (size > MAX_PDF) return { path: abs, kind: 'pdf', mime, size, error: encodeError('files.tooLarge') }
        const buf = await fsReadFile(abs)
        return { path: abs, kind: 'pdf', mime, size, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
      }
      const fh = await open(abs, 'r')
      try {
        const buf = Buffer.alloc(Math.min(size, MAX_TEXT))
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
        const data = buf.subarray(0, bytesRead)
        let kind: FileKind
        if (key === 'md' || key === 'markdown') kind = 'markdown'
        else if (key === 'html' || key === 'htm') kind = 'html'
        else if (TEXT_EXT.has(key)) kind = 'text'
        else kind = data.subarray(0, SNIFF).includes(0) ? 'binary' : 'text'
        if (kind === 'binary') return { path: abs, kind, mime: 'application/octet-stream', size }
        const mime = kind === 'markdown' ? 'text/markdown' : kind === 'html' ? 'text/html' : 'text/plain'
        const out: FileContent = { path: abs, kind, mime, size, text: data.toString('utf8'), language }
        if (size > MAX_TEXT) out.truncated = true
        return out
      } finally {
        await fh.close()
      }
    } catch (e) {
      return { path: abs, kind: 'binary', mime: 'application/octet-stream', size, error: errorText(e) }
    }
  }

  const homeDir = (): string => resolve(home)

  /** The checked real path to open, or why not; with `reveal`, show that path in Finder instead (type not in OPEN_EXT,
   * a folder, or an executable file). */
  async function openTarget(path: string): Promise<{ error: string; reveal?: string } | { path: string }> {
    if (empty(path)) return { error: encodeError('common.notFound') }
    const abs = norm(path)
    if (await refused(abs)) return { error: SENSITIVE_MESSAGE }
    let real: string
    try {
      real = await realpath(abs)
    } catch (e) {
      return { error: errorText(e) }
    }
    const ok = (p: string): boolean => OPEN_EXT.has(extname(p).toLowerCase())
    try {
      const st = await stat(real)
      if (!ok(abs) || !ok(real) || !st.isFile() || (st.mode & 0o111) !== 0) return { error: EXEC_MESSAGE, reveal: real }
    } catch (e) {
      return { error: errorText(e) }
    }
    return { path: real }
  }

  async function places(): Promise<Place[]> {
    // Downloads and Home stay last: the docs service uses places() as its write boundary.
    const cand: Place[] = [
      ...(opts.documentRoots?.() ?? []).map((r) => ({ label: r.label, path: norm(r.path) })),
      { label: tMain('files.places.downloads'), path: join(home, 'Downloads') },
      { label: tMain('files.places.home'), path: resolve(home) }
    ]
    const out: Place[] = []
    for (const c of cand) {
      try {
        if ((await stat(c.path)).isDirectory()) out.push(c)
      } catch {
        /* missing */
      }
    }
    return out
  }

  return { listDir, readFile, homeDir, places, norm, openTarget }
}

let protectedDirs: readonly string[] = []
/** Main sets this once at startup (the app's userData dir); the shared service refuses everything under it. */
export function setSensitiveDirs(dirs: readonly string[]): void {
  protectedDirs = [...dirs]
}

let rootsGetter: () => readonly DocumentRoot[] = () => []
/** Services wiring sets this once (prefs.documentRoots); the shared service reads it on every places() call. */
export function setDocumentRoots(get: () => readonly DocumentRoot[]): void {
  rootsGetter = get
}

const def = createFsService(homedir(), { sensitiveDirs: () => protectedDirs, documentRoots: () => rootsGetter() })
export const listDir = def.listDir
export const readFile = def.readFile
export const homeDir = def.homeDir
export const places = def.places
export const openTarget = def.openTarget
export const normPath = def.norm
