import fs from 'node:fs'
import { lstat, mkdir, open as openFile, readdir, readFile, realpath, rename, stat, writeFile, chmod, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { Place } from '../../shared/files'
import { isDocPath, NOT_UTF8, USER_AUTHOR, type DocChange, type DocEntry, type DocFile, type DocLinkRef, type DocLinks, type DocListing, type DocVersion, type DocWriteResult, type DocsPrefs } from '../../shared/docs'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { changeSummary, docMeta, docSizeLabel, groupedNumber } from '../../shared/markdown'
import { tMain } from '../i18n'
import { currentLanguage } from '../prefs'
import { createFsService } from '../files/fs-service'
import { StateFile } from '../state-file'
import { checkName, createRootGuard, DocsError, inside, realish, relPath } from './guard'
import { DocHistory, hashText } from './history'
import { guardedEngineHomes } from '../engine/current'

const tr = (key: string, options?: Record<string, unknown>): string => tMain(key, options)

/** Author recorded for a change on disk nobody announced (a bot's own file tool, another app). */
export const EXTERNAL_AUTHOR = '?'

const MAX_DOC = 2 * 1024 * 1024
const MAX_IMAGE = 25 * 1024 * 1024
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
const BOT_PRESENCE_MS = 5 * 60 * 1000
/** Listing: files up to this size are read whole (word count); bigger ones only their head (title, icon), labelled by size. */
const LIST_FULL = 64 * 1024
const LIST_HEAD = 8 * 1024
/** Folders the backlink scan never walks into. */
const SKIP_DIRS = new Set(['node_modules', '.git'])
/** Agent instruction files a bot must never write through the doc tools (prompt-injection persistence). */
const BOT_DENIED_NAMES = new Set(['claude.md', 'agents.md', 'gemini.md'])
const BOT_SCOPE = 'docs.botScope'

/** The file's bytes are not valid UTF-8: writing it back would destroy them. */
export class NotUtf8Error extends DocsError {
  constructor(readonly lossy: string) {
    super('docs.notUtf8')
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const utf8Lossy = new TextDecoder('utf-8', { ignoreBOM: true })
const WATCH_DEBOUNCE_MS = 150

export interface DocsServiceOptions {
  home: string
  places: () => Promise<Place[]>
  /** userData: history and prefs live here (never next to the documents). */
  dataDir: string
  /** Moves a path to the Trash (main: shell.trashItem). */
  trash: (path: string) => Promise<void>
  /** Push to the renderer: an open document changed on disk. */
  onChange?: (c: DocChange) => void
  onPresence?: (path: string, bot: string | null) => void
  sensitiveDirs?: () => readonly string[]
  now?: () => number
}

const fmtBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`)

/** "Q1 marketing plan" -> "q1-marketing-plan" (file names for new documents). */
export function slugify(title: string): string {
  const s = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return s || 'untitled'
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

async function uniquePath(dir: string, stem: string, ext: string): Promise<string> {
  for (let i = 1; i < 1000; i++) {
    const p = join(dir, i === 1 ? `${stem}${ext}` : `${stem}-${i}${ext}`)
    if (!(await exists(p))) return p
  }
  throw new DocsError('docs.noFreeName')
}

/** Atomic write in the same folder (keeps the mode of the file it replaces). */
async function atomicWrite(p: string, data: string | Uint8Array): Promise<void> {
  const tmp = join(dirname(p), `.${basename(p)}.${process.pid}.${Date.now()}.tmp`)
  let mode: number | undefined
  try {
    mode = (await stat(p)).mode & 0o777
  } catch {
    /* new file */
  }
  try {
    await writeFile(tmp, data, { flag: 'wx' })
    if (mode !== undefined) await chmod(tmp, mode)
    await rename(tmp, p)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

export function createDocsService(o: DocsServiceOptions) {
  const now = o.now ?? Date.now
  const fsv = createFsService(o.home, { sensitiveDirs: o.sensitiveDirs })
  const rootPaths = async () => (await o.places()).map((p) => p.path)
  const guard = createRootGuard(rootPaths, o.home, o.sensitiveDirs)
  const history = new DocHistory(join(o.dataDir, 'doc-history'), now)
  const prefsFile = new StateFile(join(o.dataDir, 'docs-prefs.json'))
  const presence = new Map<string, { bot: string; until: number }>()
  /** Last text hash this app saw for each open/known document (own writes and reads): the watcher ignores those. */
  const known = new Map<string, string>()

  const presenceOf = (p: string): string | undefined => {
    const v = presence.get(p)
    if (!v) return undefined
    if (v.until < now()) {
      presence.delete(p)
      return undefined
    }
    return v.bot
  }
  function setPresence(p: string, bot: string | null, ms = BOT_PRESENCE_MS): void {
    if (bot) presence.set(p, { bot, until: now() + ms })
    else presence.delete(p)
    o.onPresence?.(p, bot)
  }

  /** The document's text; NotUtf8Error (carrying a lossy decoding for display) when the bytes are not UTF-8. */
  async function readText(p: string): Promise<string> {
    const st = await stat(p)
    if (!st.isFile()) throw new DocsError('docs.notFile')
    if (st.size > MAX_DOC) throw new DocsError('docs.tooLarge')
    const bytes = await readFile(p)
    try {
      return utf8.decode(bytes)
    } catch {
      throw new NotUtf8Error(utf8Lossy.decode(bytes))
    }
  }

  /** The first `n` bytes of a file as text (a cut character at the end is dropped). */
  async function readHead(p: string, n: number): Promise<string> {
    const fh = await openFile(p, 'r')
    try {
      const buf = Buffer.alloc(n)
      const { bytesRead } = await fh.read(buf, 0, n, 0)
      return utf8Lossy.decode(buf.subarray(0, bytesRead)).replace(/\uFFFD+$/, '')
    } finally {
      await fh.close()
    }
  }

  // ---- listing ----

  async function folderLabel(p: string, showHidden: boolean): Promise<string | undefined> {
    try {
      const names = (await readdir(p)).filter((n) => showHidden || !n.startsWith('.'))
      if (names.length && names.every((n) => IMAGE_EXT.has(extname(n).toLowerCase()))) return tr('docs.size.images', { count: names.length, n: groupedNumber(names.length, currentLanguage()) })
      return tr('docs.size.items', { count: names.length, n: groupedNumber(names.length, currentLanguage()) })
    } catch {
      return undefined
    }
  }

  async function list(dir: string, showHidden: boolean): Promise<DocListing> {
    const r = await fsv.listDir(dir, showHidden)
    const entries: DocEntry[] = await Promise.all(
      r.entries.map(async (e): Promise<DocEntry> => {
        if (e.error) return e
        const author = (await history.lastAsync(e.path))?.author
        if (e.isDir) return { ...e, sizeLabel: await folderLabel(e.path, showHidden), author }
        if (isDocPath(e.name) && (e.size ?? 0) <= MAX_DOC) {
          try {
            const size = e.size ?? 0
            if (size > LIST_FULL) {
              const m = docMeta(await readHead(e.path, LIST_HEAD))
              return { ...e, ...m, sizeLabel: fmtBytes(size), author, editing: presenceOf(e.path) }
            }
            const text = utf8Lossy.decode(await readFile(e.path))
            const m = docMeta(text)
            return { ...e, ...m, sizeLabel: docSizeLabel(text, tr, currentLanguage()), author, editing: presenceOf(e.path) }
          } catch {
            return { ...e, author }
          }
        }
        return { ...e, sizeLabel: e.size !== undefined ? fmtBytes(e.size) : undefined, author }
      })
    )
    return { ...r, entries }
  }

  // ---- documents ----

  async function open(path: string): Promise<DocFile> {
    const p = await guard.check(path, { mustExist: true })
    if (!isDocPath(p)) throw new DocsError('docs.mdOnlyOpen')
    let text: string
    try {
      text = await readText(p)
    } catch (e) {
      if (!(e instanceof NotUtf8Error)) throw e
      // Shown (with U+FFFD for the bad bytes) but never saved: the original bytes stay on disk untouched.
      return { path: p, text: e.lossy, hash: hashText(e.lossy), mtime: (await stat(p)).mtimeMs, editing: presenceOf(p), readOnly: true, notice: NOT_UTF8 }
    }
    const hash = hashText(text)
    known.set(p, hash)
    return { path: p, text, hash, mtime: (await stat(p)).mtimeMs, editing: presenceOf(p) }
  }

  /**
   * Writes `text` if the file still has `baseHash` (null: a new or blindly overwritten file); records the version.
   * `strict` (the editor's saves): a null base never overwrites an existing file, it is a conflict.
   * `goneIfMissing` (the phone's saves): a base hash names a file that was there; if it is not any more (moved or
   * trashed on the Mac), nothing is written and it throws docs.gone, instead of making the file again where it was.
   */
  async function write(path: string, text: string, baseHash: string | null, author: string = USER_AUTHOR, kind: DocVersion['kind'] = 'edit', note?: string, strict = false, goneIfMissing = false): Promise<DocWriteResult> {
    const p = await guard.check(path)
    if (!isDocPath(p)) throw new DocsError('docs.mdOnlyWrite')
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_DOC) throw new DocsError('docs.tooLarge')
    let disk: string | null = null
    try {
      disk = await readText(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (disk === null && baseHash !== null && goneIfMissing) throw new DocsError('docs.gone')
    if (disk !== null && (baseHash !== null || strict) && hashText(disk) !== baseHash) {
      const dh = hashText(disk)
      const last = history.lastSaved(p)
      const by = last && last.hash === dh ? last.author : presenceOf(p)
      // The other side of the conflict is kept in the history too, so both originals can be restored.
      if (!last || last.hash !== dh) recordDisk(p, disk)
      return { ok: false, conflict: { text: disk, hash: dh, author: by, at: (await stat(p)).mtimeMs } }
    }
    // The text on disk before the app's first recorded change becomes the first version (so it can be restored).
    // Its author is unknown: another bot working on it, else the user (the writer itself did not write it).
    const other = presenceOf(p)
    if (disk !== null && !history.lastSaved(p)) history.record(p, disk, other && other !== author ? other : USER_AUTHOR, 'create', tr('docs.version.earlier'))
    else if (disk !== null && history.lastSaved(p)?.hash !== hashText(disk)) recordDisk(p, disk)
    await mkdir(dirname(p), { recursive: true })
    await atomicWrite(p, text)
    const hash = hashText(text)
    known.set(p, hash)
    const summary = note ?? (disk === null ? tr('docs.version.created') : changeSummary(disk, text, tr))
    history.record(p, text, author, disk === null ? 'create' : kind, summary)
    return { ok: true, hash, mtime: (await stat(p)).mtimeMs }
  }

  /** A text found on disk that the history does not have yet (someone else's save). */
  function recordDisk(p: string, disk: string): void {
    const last = history.lastSaved(p)
    if (!last) history.record(p, disk, presenceOf(p) ?? USER_AUTHOR, 'create', tr('docs.version.earlier'))
    else history.record(p, disk, presenceOf(p) ?? EXTERNAL_AUTHOR, 'edit', changeSummary(history.read(p, last.id) ?? '', disk, tr))
  }

  /** Sets the user's unsaved text aside in the history (a conflict is open): it is never lost, and can be restored. */
  async function stash(path: string, text: string): Promise<DocVersion | null> {
    const p = await guard.check(path, { mustExist: true })
    if (!isDocPath(p)) throw new DocsError('docs.mdOnly')
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_DOC) throw new DocsError('docs.tooLarge')
    return history.record(p, text, USER_AUTHOR, 'stash', tr('docs.version.stash'))
  }

  async function create(dir: string, title: string): Promise<string> {
    const d = await guard.check(dir, { allowRoot: true, mustExist: true })
    const t = typeof title === 'string' && title.trim() ? title.trim() : tr('docs.version.untitled')
    const p = await uniquePath(d, slugify(t), '.md')
    await guard.check(p)
    const r = await write(p, `# ${t}\n\n`, null, USER_AUTHOR, 'create', tr('docs.version.created'))
    if (!r.ok) throw new DocsError('docs.createFailed')
    return p
  }

  async function makeDir(parent: string, name: string): Promise<string> {
    const d = await guard.check(parent, { allowRoot: true, mustExist: true })
    const p = join(d, checkName(name))
    await guard.check(p)
    if (await exists(p)) throw new DocsError('docs.nameTaken')
    await mkdir(p)
    return p
  }

  /** Every .md under `p` (the backlink scan); bounded, never inside node_modules, .git or hidden folders. */
  async function docsUnder(p: string, out: string[] = [], depth = 0): Promise<string[]> {
    if (depth > 8 || out.length > 2000) return out
    let ents: fs.Dirent[]
    try {
      ents = await readdir(p, { withFileTypes: true })
    } catch {
      return out
    }
    for (const e of ents) {
      const c = join(p, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) await docsUnder(c, out, depth + 1)
      }
      else if (e.isFile() && isDocPath(e.name)) out.push(c)
    }
    return out
  }

  async function moveOne(from: string, to: string): Promise<void> {
    // A case-only rename (a.md -> A.md) on a case-insensitive disk finds the file itself at `to`: go through a temp name.
    const caseOnly = to !== from && to.normalize('NFC').toLowerCase() === from.normalize('NFC').toLowerCase()
    if (!caseOnly && (await exists(to))) throw new DocsError('docs.exists', { name: basename(to) })
    const isDir = (await lstat(from)).isDirectory()
    try {
      if (caseOnly) {
        const tmp = join(dirname(from), `.${basename(from)}.${process.pid}.${Date.now()}.mv`)
        await rename(from, tmp)
        await rename(tmp, to)
      } else await rename(from, to)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EXDEV') throw new DocsError('docs.crossDevice')
      throw e
    }
    left(from, to)
    const pairs: [string, string][] = isDir ? history.moveTree(from, to, inside) : isDocPath(from) ? [[from, to]] : []
    if (!isDir && pairs.length) history.move(from, to)
    for (const [d, nd] of pairs) if (known.has(d)) known.set(nd, known.get(d)!)
    if (isDir) for (const [k, v] of [...known]) if (inside(k, from) && k !== from) known.set(join(to, relative(from, k)), v)
  }

  async function renameEntry(path: string, newName: string): Promise<string> {
    const from = await guard.check(path, { mustExist: true })
    const to = join(dirname(from), checkName(newName))
    if (to === from) return from
    await guard.check(to)
    await moveOne(from, to)
    return to
  }

  async function move(paths: string[], destDir: string): Promise<string[]> {
    const dest = await guard.check(destDir, { allowRoot: true, mustExist: true })
    if (!(await stat(dest)).isDirectory()) throw new DocsError('docs.destNotFolder')
    const out: string[] = []
    for (const raw of Array.isArray(paths) ? paths : []) {
      const from = await guard.check(raw, { mustExist: true })
      if (inside(dest, from)) throw new DocsError('docs.moveIntoSelf')
      const to = join(dest, basename(from))
      if (to === from) continue
      await guard.check(to)
      await moveOne(from, to)
      out.push(to)
    }
    return out
  }

  async function trash(paths: string[]): Promise<void> {
    for (const raw of Array.isArray(paths) ? paths : []) {
      const p = await guard.check(raw, { mustExist: true })
      await o.trash(p)
      left(p, null)
    }
  }

  /** Saves an image next to the document (assets/) and returns the relative markdown link target. */
  async function saveImage(docPath: string, bytes: Uint8Array, name: string): Promise<string> {
    const doc = await guard.check(docPath)
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new DocsError('docs.emptyImage')
    if (bytes.byteLength > MAX_IMAGE) throw new DocsError('docs.imageTooLarge')
    const ext = extname(String(name ?? '')).toLowerCase()
    if (!IMAGE_EXT.has(ext)) throw new DocsError('docs.notImage')
    const dir = join(dirname(doc), 'assets')
    await guard.check(dir)
    await mkdir(dir, { recursive: true })
    const p = await uniquePath(dir, slugify(basename(String(name), ext)), ext)
    await guard.check(p)
    await writeFile(p, bytes, { flag: 'wx' })
    return `assets/${basename(p)}`
  }

  /** Data URL of an image a document links to (relative to the document), for the editor. */
  async function imageData(docPath: string, src: string): Promise<string | null> {
    if (/^(https?:|data:)/i.test(src)) return null
    const doc = await guard.check(docPath)
    let target: string
    try {
      target = await guard.check(resolve(dirname(doc), decodeURI(src)), { mustExist: true })
    } catch {
      return null
    }
    const r = await fsv.readFile(target)
    return r.kind === 'image' && r.dataUrl ? r.dataUrl : null
  }

  // ---- history ----

  async function versions(path: string): Promise<DocVersion[]> {
    return history.list(await guard.check(path))
  }
  async function versionText(path: string, id: string): Promise<string | null> {
    return history.read(await guard.check(path), String(id ?? ''))
  }
  async function restore(path: string, id: string, baseHash: string | null): Promise<DocWriteResult> {
    const p = await guard.check(path, { mustExist: true })
    const text = history.read(p, String(id ?? ''))
    if (text === null) throw new DocsError('docs.versionGone')
    const v = history.list(p).find((x) => x.id === id)
    return write(p, text, baseHash, USER_AUTHOR, 'restore', tr('docs.version.restored', { when: v ? `${formatDate(new Date(v.at), currentLanguage(), 'shortMonth')} ${formatTime(new Date(v.at), currentLanguage())}` : '' }).trim(), true)
  }

  // ---- bots (MCP) ----

  /** The longest root `p` lies in (as given or resolved), or undefined. */
  function rootOf(p: string, roots: string[]): string | undefined {
    return roots.filter((r) => inside(p, r)).sort((a, b) => b.length - a.length)[0]
  }
  /** No hidden segment between the root and `p`. */
  function visibleUnder(p: string, roots: string[]): boolean {
    const r = rootOf(p, roots)
    return !!r && !relative(r, p).split(sep).some((s) => s.startsWith('.'))
  }

  /**
   * The doc tools' scope (stricter than the user's): a .md inside the Documents places, where neither the path nor
   * the real path of any folder on the way passes a hidden (dot) folder, ~/.hermes, or a symlink out; never an agent
   * instruction file (CLAUDE.md, AGENTS.md).
   */
  async function botCheck(path: string): Promise<string> {
    const p = await guard.check(path)
    if (!isDocPath(p)) throw new DocsError(BOT_SCOPE)
    const roots = await guard.roots()
    const homes = guardedEngineHomes(o.home)
    const engineHomes = [...homes, ...(await Promise.all(homes.map((h) => realpath(h).catch(() => h))))]
    const inEngineDir = (x: string) => engineHomes.some((h) => inside(x, h))
    const real = await realish(p)
    for (const x of [p, real]) {
      if (BOT_DENIED_NAMES.has(basename(x).toLowerCase())) throw new DocsError(BOT_SCOPE)
      if (inEngineDir(x) || !visibleUnder(x, roots)) throw new DocsError(BOT_SCOPE)
    }
    // Every existing folder on the way, resolved on its own (a symlinked folder anywhere in the chain).
    const root = rootOf(p, roots)!
    let cur = dirname(p)
    while (inside(cur, root) && cur !== dirname(cur)) {
      const r = await realpath(cur).catch(() => null)
      if (r !== null && (inEngineDir(r) || !visibleUnder(r, roots))) throw new DocsError(BOT_SCOPE)
      if (cur === root) break
      cur = dirname(cur)
    }
    return p
  }

  async function botWrite(profile: string, path: string, text: string, note?: string): Promise<{ path: string; hash: string }> {
    const p = await botCheck(path)
    setPresence(p, profile)
    const r = await write(p, text, null, profile, 'edit', note)
    if (!r.ok) throw new DocsError('docs.writeFailed')
    o.onChange?.({ path: p, text, hash: r.hash, at: now(), author: profile })
    return { path: p, hash: r.hash }
  }

  async function botAppend(profile: string, path: string, text: string, note?: string): Promise<{ path: string; hash: string }> {
    const p = await botCheck(path)
    let cur = ''
    try {
      cur = await readText(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    const glue = !cur || cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n'
    return botWrite(profile, p, cur + glue + String(text ?? ''), note)
  }

  // ---- watching open documents ----

  const watchers = new Map<string, { w: fs.FSWatcher; refs: number; timer: NodeJS.Timeout | null }>()

  /** Watched documents that are known to have left their place (told once). */
  const gone = new Set<string>()

  /** Tells the editors of the watched documents at or under `from` where they went (`to`), or that they are gone. */
  function left(from: string, to: string | null): void {
    for (const w of [...watchers.keys()]) {
      if (!inside(w, from) || gone.has(w)) continue
      gone.add(w)
      o.onChange?.({ path: w, text: '', hash: '', at: now(), movedTo: to === null ? null : w === from ? to : join(to, relative(from, w)) })
    }
  }

  async function onDisk(p: string): Promise<void> {
    let text: string
    try {
      text = await readText(p)
    } catch (e) {
      // Deleted or moved away by another program: the editor keeps its text, and is told that the file is gone.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !(await exists(p))) left(p, null)
      return
    }
    gone.delete(p)
    const hash = hashText(text)
    if (known.get(p) === hash) return
    const before = history.lastSaved(p)
    known.set(p, hash)
    const author = presenceOf(p) ?? EXTERNAL_AUTHOR
    if (!before || before.hash !== hash) {
      const prevText = before ? history.read(p, before.id) ?? '' : ''
      if (!before) history.record(p, text, author, 'edit', tr('docs.version.changedOnDisk'))
      else history.record(p, text, author, 'edit', changeSummary(prevText, text, tr))
    }
    o.onChange?.({ path: p, text, hash, at: now(), author: author === EXTERNAL_AUTHOR ? undefined : author })
  }

  async function watch(path: string): Promise<void> {
    const p = await guard.check(path, { mustExist: true })
    gone.delete(p)
    const cur = watchers.get(p)
    if (cur) {
      cur.refs++
      return
    }
    // The folder is watched (an atomic save replaces the file's inode), filtered to this file name.
    const w = fs.watch(dirname(p), { persistent: false }, (_ev, file) => {
      if (file && String(file) !== basename(p)) return
      const entry = watchers.get(p)
      if (!entry) return
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        entry.timer = null
        void onDisk(p)
      }, WATCH_DEBOUNCE_MS)
    })
    w.on('error', () => undefined)
    watchers.set(p, { w, refs: 1, timer: null })
  }

  function unwatch(path: string): void {
    const p = resolve(String(path ?? ''))
    const cur = watchers.get(p)
    if (!cur) return
    if (--cur.refs > 0) return
    gone.delete(p)
    if (cur.timer) clearTimeout(cur.timer)
    cur.w.close()
    watchers.delete(p)
  }

  function stop(): void {
    for (const [p] of watchers) {
      const c = watchers.get(p)!
      c.refs = 1
      unwatch(p)
    }
  }

  // ---- links ----

  async function placeOf(p: string): Promise<Place | undefined> {
    return (await o.places()).filter((pl) => inside(p, pl.path)).sort((a, b) => b.path.length - a.path.length)[0]
  }

  async function ref(target: string, place: Place | undefined): Promise<DocLinkRef> {
    const ext = extname(target).toLowerCase()
    const kind: DocLinkRef['kind'] = isDocPath(target) ? 'doc' : IMAGE_EXT.has(ext) ? 'image' : 'file'
    let title = basename(target, isDocPath(target) ? ext : '')
    let icon: string | undefined
    let ok = false
    try {
      const st = await stat(target)
      ok = st.isFile() || st.isDirectory()
      if (ok && kind === 'doc' && st.size <= MAX_DOC) {
        const m = docMeta(utf8Lossy.decode(await readFile(target)))
        title = m.title ?? title
        icon = m.icon
      }
    } catch {
      ok = false
    }
    const sub = place ? relPath(place.path, dirname(target)) || place.label : dirname(target)
    return { path: target, title, sub, exists: ok, kind, ...(icon ? { icon } : {}) }
  }

  const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g

  function targetsIn(doc: string, text: string): string[] {
    const out: string[] = []
    for (const m of text.matchAll(LINK)) {
      const href = m[1]
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) continue
      try {
        out.push(resolve(dirname(doc), decodeURI(href.split('#')[0])))
      } catch {
        /* bad escape */
      }
    }
    return [...new Set(out)]
  }

  async function links(path: string): Promise<DocLinks> {
    const p = await guard.check(path, { mustExist: true })
    const place = await placeOf(p)
    const text = await readText(p).catch((e) => (e instanceof NotUtf8Error ? e.lossy : Promise.reject(e)))
    const outgoing = await Promise.all(targetsIn(p, text).map((t) => ref(t, place)))
    const incoming: DocLinkRef[] = []
    // Backlinks: the .md files of the same place (the home folder is too big to scan: only the document's own folder tree).
    const scanRoot = place && place.path !== o.home ? place.path : dirname(p)
    for (const d of (await docsUnder(scanRoot)).slice(0, 1500)) {
      if (d === p) continue
      try {
        const st = await stat(d)
        if (st.size > MAX_DOC) continue
        const t = utf8Lossy.decode(await readFile(d))
        if (targetsIn(d, t).includes(p)) incoming.push(await ref(d, place))
      } catch {
        /* unreadable */
      }
    }
    return { incoming, outgoing }
  }

  // ---- doc tools per bot (Settings › MCP) ----

  const toolsFile = new StateFile(join(o.dataDir, 'doc-tools.json'))
  /** Bots whose doc_write / doc_append are off (default: on for every bot). */
  const toolsOff = (): string[] => {
    const v = toolsFile.read<{ off?: unknown }>({})
    return Array.isArray(v.off) ? v.off.filter((x): x is string => typeof x === 'string') : []
  }
  const docToolsEnabled = (profile: string): boolean => !toolsOff().includes(profile)
  function setDocToolsEnabled(profile: string, on: boolean): boolean {
    const name = String(profile ?? '').trim()
    if (!name) throw new DocsError('common.pickBot')
    const rest = toolsOff().filter((x) => x !== name)
    toolsFile.write({ off: on ? rest : [...rest, name] })
    return on
  }

  // ---- prefs ----

  function prefs(): DocsPrefs {
    const v = prefsFile.read<Partial<DocsPrefs>>({})
    return { favorites: Array.isArray(v.favorites) ? v.favorites.filter((x): x is string => typeof x === 'string') : [] }
  }
  async function setFavorite(path: string, on: boolean): Promise<DocsPrefs> {
    const p = await guard.check(path, { allowRoot: true })
    const cur = prefs().favorites.filter((x) => x !== p)
    const next = { favorites: on ? [...cur, p] : cur }
    prefsFile.write(next)
    return next
  }

  return {
    guard,
    list,
    open,
    write,
    stash,
    create,
    makeDir,
    rename: renameEntry,
    move,
    trash,
    saveImage,
    imageData,
    versions,
    versionText,
    restore,
    botWrite,
    botAppend,
    watch,
    unwatch,
    stop,
    links,
    prefs,
    setFavorite,
    setPresence,
    presenceOf,
    docToolsEnabled,
    setDocToolsEnabled
  }
}

export type DocsService = ReturnType<typeof createDocsService>
