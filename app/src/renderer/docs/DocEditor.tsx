import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
// The document editor: header (crumbs, save state, bot presence, ★, Share with the bot, panel, ⋯), cover + icon,
// title, the Milkdown body (slash menu, selection toolbar, block handle, image paste/drop), autosave guarded by the
// file hash, live reload of a bot's change (changed blocks highlighted), the conflict flow and the right panel.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { USER_AUTHOR, type DocFile, type DocVersion } from '../../shared/docs'
import type { Place } from '../../shared/files'
import type { Lang } from '../../shared/i18n'
import { formatNumber, formatTime } from '../../shared/i18n/format'
import { patchFrontMatter, splitFrontMatter, wordCount } from '../../shared/markdown'
import { mayFocus } from '../dictation/field'
import { MicButton } from '../dictation/MicButton'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { botColor } from '../ui/botColor'
import { errorText } from '../ui/errorText'
import { ConflictView, possessive, type Conflict } from './ConflictView'
import { DocPanel, type PanelTab } from './DocPanel'
import { eolOf } from './blocks'
import { DocEngine, filterSlash, SLASH_ITEMS, type HoverBlock, type SelectionBox, type SlashState } from './engine'
import { authorLabel, baseName, COVER_NAMES, coverCss, coverName, historyVerb, isCoverImage, stemOf, whenLabel } from './format'
import { AuthorDot, PopMenu, type MenuEntry } from './parts'
import { SharePopover } from './SharePopover'

interface Props {
  path: string
  place: Place | null
  favorite: boolean
  onFavorite(on: boolean): void
  onCrumb(path: string): void
  onClose(): void
  onOpenDoc(path: string): void
  /** Whether the folder tree beside the editor is shown; the toggle sits at the start of the header. */
  sideOpen?: boolean
  onToggleSide?(): void
}

type SaveState = 'loading' | 'saved' | 'dirty' | 'saving' | 'conflict' | 'error' | 'readonly'

/** Above this size a live bot change is not diffed block by block for the highlight (keeps the UI responsive). */
const HIGHLIGHT_MAX = 200_000

const PANEL_KEY = 'nisso.docs.panel'
const EMOJIS = ['🎯', '📌', '📈', '📊', '🗂️', '📝', '💡', '🚀', '✅', '📣', '🧭', '🏷️', '💰', '🛠️', '📅', '🔒', '🌱', '⭐', '📦', '🧾']
const TITLE = /^#[ \t]+(.+?)[ \t#]*(\r?\n|$)/

/** The body's leading `# Title` line (kept byte for byte while the title is unchanged). */
export function splitTitle(body: string): {
  line: string | null
  title: string
  gap: string
  rest: string
} {
  const m = TITLE.exec(body)
  if (!m) return { line: null, title: '', gap: '', rest: body }
  const after = body.slice(m[0].length)
  const gap = /^(?:[ \t]*\r?\n)*/.exec(after)![0]
  return { line: m[0], title: m[1].trim(), gap, rest: after.slice(gap.length) }
}

const BLOCK_MENU_KINDS = ['text', 'h1', 'h2', 'h3', 'bullet', 'quote', 'callout'] as const
const BLOCK_MENU = BLOCK_MENU_KINDS.map((k) => SLASH_ITEMS.find((i) => i.kind === k)!)

export function DocEditor({ path, place, favorite, onFavorite, onCrumb, onClose, onOpenDoc, sideOpen, onToggleSide }: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const clock = (ms: number) => formatTime(new Date(ms), lang)
  const nav = useNav()
  const host = usePaneHost()
  const names = useBotNames()
  const bots = useBots()
  const mount = useRef<HTMLDivElement>(null)
  const engine = useRef<DocEngine | null>(null)
  const [state, setState] = useState<SaveState>('loading')
  const [error, setError] = useState<string | null>(null)
  const [fm, setFm] = useState('')
  const [title, setTitle] = useState('')
  const titleLine = useRef<{ line: string | null; title: string; gap: string }>({ line: null, title: '', gap: '' })
  const hash = useRef<string | null>(null)
  const saved = useRef('')
  const [mtime, setMtime] = useState(0)
  const [words, setWords] = useState(0)
  const [editing, setEditing] = useState<string | null>(null)
  const [versions, setVersions] = useState<DocVersion[]>([])
  const [panel, setPanel] = useState<PanelTab | null>(() => {
    const v = window.localStorage.getItem(PANEL_KEY)
    return v === 'none' ? null : v === 'links' ? 'links' : 'history'
  })
  const [share, setShare] = useState<{ quote?: string } | null>(null)
  const [more, setMore] = useState<{ x: number; y: number } | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [compare, setCompare] = useState(false)
  const [slash, setSlash] = useState<SlashState | null>(null)
  const [slashAt, setSlashAt] = useState(0)
  const [sel, setSel] = useState<SelectionBox | null>(null)
  const [hover, setHover] = useState<HoverBlock | null>(null)
  const [blockMenu, setBlockMenu] = useState<{ x: number; y: number } | null>(null)
  const [linkInput, setLinkInput] = useState<string | null>(null)
  const [upload, setUpload] = useState<{ name: string; pct: number } | null>(null)
  const [iconPick, setIconPick] = useState(false)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [preview, setPreview] = useState<DocVersion | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pathRef = useRef(path)
  pathRef.current = path
  /** The document was opened for editing (not failed, not read-only): only then is anything ever saved. */
  const writable = useRef(false)
  const [readOnly, setReadOnly] = useState<string | null>(null)
  /** A leading BOM and the line ending of the loaded text (written back as they were). */
  const bom = useRef('')
  const eol = useRef<'\n' | '\r\n'>('\n')
  /** Single-flight saves: the one in progress, and whether another is due after it. */
  const inflight = useRef<Promise<void> | null>(null)
  const again = useRef(false)
  /** Hashes of our own saves (a push of one of them is not someone else's change). */
  const own = useRef(new Set<string>())

  const fmData = useMemo(() => splitFrontMatter(fm).data, [fm])
  const icon = typeof fmData.icon === 'string' ? fmData.icon : undefined
  const cover = typeof fmData.cover === 'string' ? fmData.cover : undefined
  const fallbackTitle = typeof fmData.title === 'string' ? fmData.title : stemOf(baseName(path))

  useEffect(() => {
    try {
      window.localStorage.setItem(PANEL_KEY, panel ?? 'none')
    } catch {
      /* no storage */
    }
  }, [panel])

  // ---- composing the file ----
  const fmRef = useRef(fm)
  fmRef.current = fm
  const titleRef = useRef(title)
  titleRef.current = title
  const compose = useCallback((): string => {
    const e = engine.current
    const body = e ? e.markdown() : ''
    const t = titleRef.current.trim()
    const tl = titleLine.current
    const nl = eol.current
    let head = ''
    if (tl.line !== null) head = t === tl.title ? tl.line + tl.gap : t ? `# ${t}${nl}${tl.gap || nl}` : ''
    else if (t && t !== tl.title) head = `# ${t}${nl}${nl}`
    return bom.current + fmRef.current + head + body
  }, [])

  const refreshVersions = useCallback(() => {
    window.nisso
      .docVersions(pathRef.current)
      .then(setVersions)
      .catch(() => undefined)
  }, [])

  const apply = useCallback(async (full: string, h: string, before?: string, author?: string) => {
    // A BOM is set aside (remark would drop it) and written back first by compose().
    bom.current = full.startsWith('\uFEFF') ? '\uFEFF' : ''
    const text = bom.current ? full.slice(1) : full
    eol.current = eolOf(text)
    const f = splitFrontMatter(text)
    const t = splitTitle(f.body)
    setFm(f.raw)
    fmRef.current = f.raw
    titleLine.current = { line: t.line, title: t.title, gap: t.gap }
    const shown = t.line !== null ? t.title : ''
    setTitle(shown)
    titleRef.current = shown
    hash.current = h
    await engine.current?.load(t.rest)
    saved.current = full
    setWords(wordCount(text))
    if (before !== undefined && author && full.length <= HIGHLIGHT_MAX) {
      const prevBody = splitTitle(splitFrontMatter(before.replace(/^\uFEFF/, '')).body).rest
      mount.current?.style.setProperty('--changed-c', author === '?' || author === USER_AUTHOR ? 'var(--accent-blue)' : botColor(author))
      engine.current?.highlightChanged(prevBody, () => changedBadge(author))
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const changedBadge = (author: string): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'doc-changed-by'
    el.contentEditable = 'false'
    const label = authorLabel(author, names, i18n.t)
    const dot = document.createElement('span')
    dot.className = 'dc-dot'
    dot.style.cssText = 'width:16px;height:16px;font-size:8px'
    dot.style.background = author === '?' || author === USER_AUTHOR ? 'var(--ink-3)' : botColor(author)
    dot.textContent = label[0]?.toUpperCase() ?? '?'
    el.append(dot, document.createTextNode(` ${i18n.t('docs.editor.changedBy', { name: label })} · ${i18n.t('docs.when.now')} · `))
    const a = document.createElement('button')
    a.type = 'button'
    a.textContent = i18n.t('docs.editor.viewChange')
    a.onmousedown = (ev) => {
      ev.preventDefault()
      setPanel('history')
      window.nisso
        .docVersions(pathRef.current)
        .then((v) => {
          setVersions(v)
          if (v[0]) setPreview(v[0])
        })
        .catch(() => undefined)
    }
    el.append(a)
    return el
  }

  // ---- save ----
  const conflictRef = useRef(conflict)
  conflictRef.current = conflict

  /** Sets the unsaved text aside in the history ("You (unsaved)"): nothing typed is lost while a conflict is open. */
  const stash = useCallback(
    (text: string, p = pathRef.current) => {
      if (!writable.current) return
      void window.nisso
        .docStash(p, text)
        .then(() => {
          if (p === pathRef.current) refreshVersions()
        })
        .catch(() => undefined)
    },
    [refreshVersions]
  )

  const raise = useCallback(
    (c: Conflict) => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      setConflict(c)
      conflictRef.current = c
      setState('conflict')
      stash(c.mine)
    },
    [stash]
  )

  const saveRef = useRef<() => Promise<void>>(async () => undefined)
  const save = useCallback(async (): Promise<void> => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (!engine.current || !writable.current || conflictRef.current) return
    // One save at a time: another one waits and then runs with the new hash (never against our own save).
    if (inflight.current) {
      again.current = true
      return inflight.current
    }
    const text = compose()
    if (text === saved.current) {
      setState((s) => (s === 'dirty' ? 'saved' : s))
      return
    }
    const run = (async () => {
      setState('saving')
      try {
        const r = await window.nisso.docWrite(pathRef.current, text, hash.current)
        if (r.ok) {
          own.current.add(r.hash)
          hash.current = r.hash
          saved.current = text
          setMtime(r.mtime)
          setWords(wordCount(text))
          setState(compose() === text ? 'saved' : 'dirty')
          refreshVersions()
        } else raise({ mine: compose(), mineAt: Date.now(), text: r.conflict.text, hash: r.conflict.hash, author: r.conflict.author, at: r.conflict.at })
      } catch (e) {
        setError(errorText(e))
        setState('error')
      }
    })()
    inflight.current = run
    try {
      await run
    } finally {
      inflight.current = null
    }
    if (again.current) {
      again.current = false
      if (!conflictRef.current && compose() !== saved.current) await saveRef.current()
    }
  }, [compose, refreshVersions, raise])
  saveRef.current = save

  const changed = useCallback(() => {
    if (!writable.current) return
    if (conflictRef.current) {
      // Autosave is paused; what is typed now is set aside again (and the comparison gets it).
      if (stashTimer.current) clearTimeout(stashTimer.current)
      stashTimer.current = setTimeout(() => {
        stashTimer.current = null
        const mine = compose()
        setConflict((c) => (c ? { ...c, mine, mineAt: Date.now() } : c))
        stash(mine)
      }, 800)
      return
    }
    setState('dirty')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void save(), 800)
  }, [save, compose, stash])

  // ---- engine ----
  const slashRef = useRef<{ s: SlashState | null; at: number }>({
    s: null,
    at: 0
  })
  slashRef.current = { s: slash, at: slashAt }
  useEffect(() => {
    const root = mount.current
    if (!root) return
    const e = new DocEngine(root, {
      onChange: () => changed(),
      onSlash: (s) => {
        setSlash((prev) => {
          if (!s) return null
          if (!prev || prev.query !== s.query) setSlashAt(0)
          return s
        })
      },
      onSlashKey: (key) => {
        const { s, at } = slashRef.current
        if (!s) return false
        const items = filterSlash(s.query, i18n.t)
        if (key === 'ArrowDown') setSlashAt((at + 1) % Math.max(1, items.length))
        else if (key === 'ArrowUp') setSlashAt((at - 1 + items.length) % Math.max(1, items.length))
        else if (key === 'Enter' || key === 'Tab') {
          const it = items[at]
          if (!it) return false
          pickSlashRef.current(it.kind, s)
        } else if (key === 'Escape') setSlash(null)
        return true
      },
      onSelection: setSel,
      onHover: setHover,
      resolveImage: (src) => window.nisso.docImage(pathRef.current, src),
      onImageFiles: (files, pos) => void uploadImages(files, pos),
      placeholder: t('docs.editor.placeholder'),
      imageLocation: (src) => i18n.t('docs.editor.imageSavedAt', { path: src })
    })
    engine.current = e
    // Nothing is editable (or saved) until the document is open; a failed open stays read-only.
    e.setEditable(false)
    writable.current = false
    setReadOnly(null)
    setConflict(null)
    conflictRef.current = null
    let live = true
    window.nisso
      .docOpen(path)
      .then(async (f: DocFile) => {
        if (!live) return
        if (f.error) {
          setError(errorText(f.error))
          setState('error')
          return
        }
        await apply(f.text, f.hash)
        setMtime(f.mtime)
        setEditing(f.editing ?? null)
        if (f.readOnly) {
          setReadOnly(f.notice ? errorText(f.notice) : t('docs.editor.readOnlyDefault'))
          setState('readonly')
          return
        }
        writable.current = true
        e.setEditable(true)
        setState('saved')
      })
      .catch((err) => {
        if (!live) return
        setError(errorText(err))
        setState('error')
      })
    refreshVersions()
    void window.nisso.docWatch(path).catch(() => undefined)
    return () => {
      live = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      if (stashTimer.current) clearTimeout(stashTimer.current)
      stashTimer.current = null
      if (writable.current) {
        // Leaving: the pending edit is saved (after a save in flight); if it cannot be, it is set aside in the history.
        const text = compose()
        const keep = () => window.nisso.docStash(path, text).catch(() => null)
        if (conflictRef.current) void keep()
        else if (text !== saved.current)
          void (inflight.current ?? Promise.resolve())
            .then(() => window.nisso.docWrite(path, text, hash.current))
            .then((r) => (r.ok ? null : keep()))
            .catch(keep)
      }
      writable.current = false
      void window.nisso.docUnwatch(path).catch(() => undefined)
      e.destroy()
      engine.current = null
    }
  }, [path]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- live changes and presence ----
  useEffect(() => {
    const off1 = window.nisso.onDocChanged((c) => {
      if (c.path !== pathRef.current || c.hash === hash.current || own.current.has(c.hash)) return
      const dirty = compose() !== saved.current
      if (writable.current && (dirty || conflictRef.current || inflight.current)) {
        raise({ mine: compose(), mineAt: Date.now(), text: c.text, hash: c.hash, author: c.author, at: c.at })
        return
      }
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      const before = saved.current
      void apply(c.text, c.hash, before, c.author ?? '?')
      setMtime(c.at)
      refreshVersions()
    })
    const off2 = window.nisso.onDocPresence((p) => {
      if (p.path === pathRef.current) setEditing(p.bot)
    })
    return () => {
      off1()
      off2()
    }
  }, [apply, compose, refreshVersions, raise])

  // Quitting the app while a conflict is open: the newest unsaved text goes to the history first.
  useEffect(() => {
    const onUnload = () => {
      if (conflictRef.current && writable.current) void window.nisso.docStash(pathRef.current, compose()).catch(() => undefined)
    }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [compose])

  // Cover image (a relative path in front matter).
  useEffect(() => {
    if (!isCoverImage(cover)) {
      setCoverUrl(null)
      return
    }
    let live = true
    window.nisso
      .docImage(path, cover!)
      .then((u) => live && setCoverUrl(u))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [cover, path])

  // ---- actions ----
  const pickSlashRef = useRef<(kind: Parameters<DocEngine['applyBlock']>[0], s: SlashState) => void>(() => undefined)
  pickSlashRef.current = (kind, s) => {
    setSlash(null)
    if (kind === 'image') {
      engine.current?.applyBlock('text', s)
      pickImage()
      return
    }
    engine.current?.applyBlock(kind, s)
  }

  const fileInput = useRef<HTMLInputElement>(null)
  const pickImage = () => fileInput.current?.click()

  async function uploadImages(files: File[], pos: number | null) {
    for (const f of files) {
      setUpload({ name: f.name || 'image.png', pct: 10 })
      try {
        const bytes = new Uint8Array(await f.arrayBuffer())
        setUpload({ name: f.name || 'image.png', pct: 64 })
        const src = await window.nisso.docSaveImage(pathRef.current, bytes, f.name || 'image.png')
        engine.current?.insertImage(src, stemOf(f.name || t('docs.imageFallbackAlt')), pos)
      } catch (e) {
        setError(errorText(e))
      }
    }
    setUpload(null)
  }

  const setMeta = (patch: Record<string, string | null>) => {
    if (!writable.current) return
    const next = patchFrontMatter(fm, patch)
    setFm(next)
    fmRef.current = next
    changed()
  }

  /** The disk changed again meanwhile: the conflict is raised anew against the newest text (mine kept). */
  const reraise = (mine: string, r: Exclude<Awaited<ReturnType<typeof window.nisso.docWrite>>, { ok: true }>) =>
    raise({ mine, mineAt: Date.now(), text: r.conflict.text, hash: r.conflict.hash, author: r.conflict.author, at: r.conflict.at })

  const resolveMine = async () => {
    const c = conflict
    if (!c) return
    const text = compose()
    const r = await window.nisso.docWrite(path, text, c.hash).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (!r.ok) return reraise(text, r)
    own.current.add(r.hash)
    hash.current = r.hash
    saved.current = text
    setConflict(null)
    conflictRef.current = null
    setCompare(false)
    setState('saved')
    refreshVersions()
  }
  const resolveTheirs = async () => {
    const c = conflict
    if (!c) return
    setConflict(null)
    conflictRef.current = null
    setCompare(false)
    await apply(c.text, c.hash)
    setState('saved')
  }
  const resolveMerged = async (text: string) => {
    const c = conflict
    if (!c) return
    const r = await window.nisso.docWrite(path, text, c.hash).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (!r.ok) return reraise(compose(), r)
    own.current.add(r.hash)
    setConflict(null)
    conflictRef.current = null
    setCompare(false)
    await apply(text, r.hash)
    setState('saved')
    refreshVersions()
  }

  const restore = async (v: DocVersion) => {
    if (!writable.current) return
    if (timer.current || inflight.current) await save()
    // During a conflict a restore is the user's explicit choice over the disk version (their unsaved text is stashed).
    const open = conflictRef.current
    if (open) stash(compose())
    const r = await window.nisso.docRestore(path, v.id, open ? open.hash : hash.current).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (r.ok) {
      own.current.add(r.hash)
      setConflict(null)
      conflictRef.current = null
      setCompare(false)
      const f = await window.nisso.docOpen(path)
      await apply(f.text, f.hash)
      setState('saved')
      refreshVersions()
    } else reraise(compose(), r)
  }

  const exportPdf = async () => {
    const body = mount.current?.querySelector('.doc-prose')?.innerHTML ?? ''
    const docTitle = title || fallbackTitle
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(docTitle)}</title><style>body{font:15px/1.7 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;color:#111}h1{font-size:30px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px}img{max-width:100%}pre{background:#f4f4f4;padding:10px}</style></head><body><h1>${esc(icon ? icon + ' ' : '')}${esc(docTitle)}</h1>${body}</body></html>`
    await window.nisso.docExportPdf(path, html).catch((e) => setError(errorText(e)))
  }

  const moreItems: MenuEntry[] = [
    {
      label: t('docs.editor.openRaw'),
      ico: '¶',
      onSelect: () => host.open({ kind: 'file', path, title: baseName(path) }, { newColumn: false })
    },
    { label: t('docs.editor.exportPdf'), ico: '⤓', onSelect: () => void exportPdf() },
    {
      label: t('docs.menu.reveal'),
      ico: '◳',
      onSelect: () => void window.nisso.revealInFinder(path)
    },
    {
      label: t('docs.menu.copyPath'),
      ico: '⧉',
      onSelect: () => void window.nisso.copyText(path)
    }
  ]

  // ---- header ----
  const rel = place && path.startsWith(place.path + '/') ? path.slice(place.path.length + 1) : path
  const relDirs = rel.split('/').slice(0, -1)
  const shownTitle = title || fallbackTitle
  const last = versions[0]
  const lastAuthor = last?.author ?? USER_AUTHOR
  const lastLabel = authorLabel(lastAuthor, names, t)
  const status =
    state === 'conflict'
      ? t('docs.editor.status.conflict')
      : state === 'saving'
        ? t('docs.editor.status.saving')
        : state === 'dirty'
          ? t('docs.editor.status.dirty')
          : state === 'error'
            ? writable.current
              ? t('docs.editor.status.saveFailed')
              : t('docs.editor.status.openFailed')
            : state === 'readonly'
              ? t('docs.editor.status.readonly')
            : state === 'loading'
              ? ''
              : t('docs.editor.status.saved')
  const coverBg = coverUrl ? `center / cover no-repeat url("${coverUrl}")` : coverCss(cover)
  const slashItems = slash ? filterSlash(slash.query, t) : []
  const theirName = conflict ? authorLabel(conflict.author, names, t) : ''
  const canEdit = writable.current
  const insertDictated = (text: string): boolean => {
    const e = engine.current
    if (!e || !writable.current) return false
    e.insertText(text)
    if (mayFocus()) e.focus()
    return true
  }

  return (
    <div className="dc-editor">
      <header className="dc-ehead">
        {onToggleSide && (
          <button
            type="button"
            className="dc-icon-btn dc-ehead-side"
            aria-label={sideOpen ? t('docs.editor.hideSide') : t('docs.editor.showSide')}
            title={sideOpen ? t('docs.editor.hideSide') : t('docs.editor.showSide')}
            aria-pressed={!!sideOpen}
            onClick={onToggleSide}
          >
            {sideOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        )}
        <nav className="dc-ecrumbs" aria-label={t('docs.page.path')}>
          {place && (
            <button type="button" className="dc-crumb" title={place.label} onClick={() => onCrumb(place.path)}>
              …
            </button>
          )}
          {relDirs.map((d, i) => (
            <span key={i} className="dc-crumb-seg">
              <span aria-hidden="true">›</span>
              <button type="button" className="dc-crumb" onClick={() => onCrumb(`${place?.path}/${relDirs.slice(0, i + 1).join('/')}`)}>
                {d}
              </button>
            </span>
          ))}
          <span className="dc-crumb-seg">
            <span aria-hidden="true">›</span>
            <span className="dc-ecrumb-doc">
              {icon && <span className="dc-ecrumb-ico">{icon}</span>}
              {shownTitle}
            </span>
          </span>
          {status && <span className={`dc-save${state === 'conflict' ? ' is-warn' : state === 'error' ? ' is-bad' : ''}`}>· {status}</span>}
        </nav>
        <span className="dc-flex" />
        {editing && state !== 'conflict' && (
          <span className="dc-presence" style={{ ['--bot' as string]: botColor(editing) }} title={t('docs.editor.working', { name: names(editing) })}>
            <AuthorDot author={editing} label={names(editing)} size={20} ring />
            {t('docs.list.editing', { name: names(editing) })}
          </span>
        )}
        {canEdit && <MicButton className="dc-icon-btn" place={`doc:${path}`} insert={insertDictated} />}
        <button type="button" className={`dc-icon-btn dc-fav${favorite ? ' is-on' : ''}`} aria-label={t('docs.page.favorite')} aria-pressed={favorite} onClick={() => onFavorite(!favorite)}>
          {favorite ? '★' : '☆'}
        </button>
        <button type="button" className="dc-btn" aria-haspopup="dialog" aria-expanded={!!share} onClick={() => setShare(share ? null : {})}>
          {t('docs.editor.share')}
        </button>
        <button type="button" className={`dc-icon-btn${panel ? ' is-on' : ''}`} aria-label={t('docs.panel.label')} aria-pressed={!!panel} onClick={() => setPanel(panel ? null : 'history')}>
          ◨
        </button>
        <button
          type="button"
          className="dc-icon-btn"
          aria-label={t('docs.list.more')}
          aria-haspopup="menu"
          aria-expanded={!!more}
          onClick={(ev) => {
            const r = ev.currentTarget.getBoundingClientRect()
            setMore({ x: r.right - 240, y: r.bottom + 6 })
          }}
        >
          ⋯
        </button>
        {share && (
          <SharePopover
            bots={bots}
            initial={editing ?? undefined}
            quote={share.quote}
            onCancel={() => setShare(null)}
            onGo={async (bot, msg) => {
              setShare(null)
              try {
                await save()
                await window.nisso.docShare(path, bot)
                setEditing(bot)
                nav.openSession('', bot, `${msg.trim()}\n\n${t('docs.editor.documentLine', { path })}`.trim())
              } catch (e) {
                setError(errorText(e))
              }
            }}
          />
        )}
      </header>
      <div className="dc-editor-row">
        <div className="dc-editor-col">
          {conflict && (
            <div className="dc-banner" role="alert">
              <span className="dc-banner-ico" aria-hidden="true">
                ⚠
              </span>
              <div className="dc-banner-text">
                <b>
                  {conflict.author && conflict.author !== '?' ? t('docs.editor.conflict.savedBy', { name: theirName }) : t('docs.editor.conflict.changedOnDisk')} ({clock(conflict.at)}).
                </b>
                <span>
                  {t('docs.editor.conflict.body', { stash: t('docs.stashLabel') })}
                </span>
              </div>
              <button type="button" className={`dc-btn${compare ? ' is-strong' : ''}`} onClick={() => setCompare(!compare)}>
                {compare ? t('docs.editor.conflict.closeCompare') : t('docs.conflict.label')}
              </button>
              <button type="button" className="dc-btn" onClick={() => void resolveMine()}>
                {t('docs.editor.conflict.keepMine')}
              </button>
              <button type="button" className="dc-btn" onClick={() => void resolveTheirs()}>
                {conflict.author && conflict.author !== '?' ? t('docs.editor.conflict.loadTheirs', { name: theirName, possessive: possessive(theirName) }) : t('docs.editor.conflict.loadDisk')}
              </button>
            </div>
          )}
          {readOnly && (
            <div className="dc-banner" role="status">
              <span className="dc-banner-ico" aria-hidden="true">
                ⓘ
              </span>
              <div className="dc-banner-text">
                <b>{readOnly}</b>
                <span>{t('docs.editor.readOnlyNote')}</span>
              </div>
            </div>
          )}
          {error && state !== 'conflict' && (
            <p className="dc-error" role="alert">
              {error}
              <button type="button" className="dc-link" onClick={() => setError(null)}>
                {t('common.close')}
              </button>
            </p>
          )}
          {conflict && compare && <ConflictView conflict={conflict} names={names} onCancel={() => setCompare(false)} onSave={(t) => void resolveMerged(t)} />}
          <div className="dc-escroll" hidden={!!(conflict && compare)} onMouseLeave={() => setHover(null)}>
            <div className={`dc-cover${coverBg ? '' : ' is-empty'}`} style={coverBg ? { background: coverBg } : undefined}>
              <div className="dc-cover-actions" hidden={!canEdit}>
                {coverBg ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setMeta({
                          cover: COVER_NAMES[(COVER_NAMES.indexOf(coverName(cover) ?? '') + 1) % COVER_NAMES.length]
                        })
                      }
                    >
                      {t('docs.editor.changeCover')}
                    </button>
                    <button type="button" onClick={() => setMeta({ cover: null })}>
                      {t('docs.editor.remove')}
                    </button>
                  </>
                ) : (
                  <>
                    {!icon && (
                      <button type="button" onClick={() => setIconPick(true)}>
                        {t('docs.editor.addIcon')}
                      </button>
                    )}
                    <button type="button" onClick={() => setMeta({ cover: COVER_NAMES[0] })}>
                      {t('docs.editor.addCover')}
                    </button>
                  </>
                )}
              </div>
            </div>
            <article className={`dc-doc${coverBg ? ' has-cover' : ''}`}>
              {icon && (
                <button type="button" className="dc-doc-icon" aria-label={t('docs.editor.changeIcon')} disabled={!canEdit} onClick={() => setIconPick(!iconPick)}>
                  {icon}
                </button>
              )}
              {iconPick && (
                <div className="dc-emoji" role="dialog" aria-label={t('docs.editor.icon')}>
                  {EMOJIS.map((e) => (
                    <button
                      key={e}
                      type="button"
                      onClick={() => {
                        setIconPick(false)
                        setMeta({ icon: e })
                      }}
                    >
                      {e}
                    </button>
                  ))}
                  {icon && (
                    <button
                      type="button"
                      className="dc-emoji-off"
                      onClick={() => {
                        setIconPick(false)
                        setMeta({ icon: null })
                      }}
                    >
                      {t('docs.editor.remove')}
                    </button>
                  )}
                </div>
              )}
              <input
                className="dc-doc-title"
                aria-label={t('docs.editor.titleLabel')}
                value={title}
                placeholder={fallbackTitle}
                readOnly={!canEdit}
                onChange={(e) => {
                  if (!writable.current) return
                  setTitle(e.target.value)
                  titleRef.current = e.target.value
                  changed()
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === 'ArrowDown') {
                    e.preventDefault()
                    engine.current?.focus()
                  }
                }}
              />
              <p className="dc-doc-meta">
                {versions.length > 0 && (
                  <>
                    {lastAuthor === USER_AUTHOR ? `${lastLabel} ${t('docs.history.verb.youEdit')}` : `${lastLabel} ${historyVerb(lastAuthor, last.kind, t)}`} {whenLabel(last?.at ?? mtime, t, lang)} ·{' '}
                  </>
                )}
                {t('docs.editor.words', { count: words, n: formatNumber(words, lang) })} · {rel}
              </p>
              <div className="dc-body" ref={mount} />
              {upload && (
                <div className="dc-upload" role="status">
                  <span>⤒ {t('docs.editor.uploading', { name: upload.name })}</span>
                  <span className="dc-upload-bar">
                    <span style={{ width: `${upload.pct}%` }} />
                  </span>
                  <span>{upload.pct}%</span>
                </div>
              )}
            </article>
            {hover && !slash && (
              <div className="dc-handle" style={{ top: hover.top + 2, left: hover.left - 44 }}>
                <button
                  type="button"
                  aria-label={t('docs.editor.addBlock')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    engine.current?.insertAfter(hover.pos, '/')
                  }}
                >
                  +
                </button>
                <span
                  className="dc-grip"
                  draggable
                  role="button"
                  tabIndex={-1}
                  aria-label={t('docs.editor.moveBlock')}
                  onDragStart={(e) => engine.current?.dragBlock(hover.pos, e.nativeEvent)}
                  onClick={(e) => setBlockMenu({ x: e.clientX, y: e.clientY })}
                >
                  ⋮⋮
                </span>
              </div>
            )}
            {sel && !slash && (
              <div className="dc-seltool" style={{ left: sel.left, top: sel.top - 44 }} onMouseDown={(e) => e.preventDefault()}>
                {linkInput !== null ? (
                  <input
                    autoFocus
                    className="dc-seltool-link"
                    placeholder={t('docs.editor.linkPlaceholder')}
                    value={linkInput}
                    onChange={(e) => setLinkInput(e.target.value)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        engine.current?.setLink(linkInput)
                        setLinkInput(null)
                      }
                      if (e.key === 'Escape') setLinkInput(null)
                    }}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={(e) =>
                        setBlockMenu({
                          x: e.currentTarget.getBoundingClientRect().left,
                          y: e.currentTarget.getBoundingClientRect().bottom + 6
                        })
                      }
                    >
                      {t('docs.block.text.title')} <span className="dc-caret">▾</span>
                    </button>
                    <span className="dc-seltool-sep" />
                    <button type="button" className="is-b" aria-label={t('docs.editor.bold')} onClick={() => engine.current?.toggleMark('strong')}>
                      B
                    </button>
                    <button type="button" className="is-i" aria-label={t('docs.editor.italic')} onClick={() => engine.current?.toggleMark('em')}>
                      I
                    </button>
                    <button type="button" onClick={() => setLinkInput('')}>
                      {t('docs.editor.link')}
                    </button>
                    <button type="button" className="is-code" aria-label={t('docs.block.code.title')} onClick={() => engine.current?.toggleMark('code')}>
                      {'</>'}
                    </button>
                    <span className="dc-seltool-sep" />
                    <button type="button" className="is-bot" onClick={() => setShare({ quote: engine.current?.selectedText() })}>
                      {t('docs.editor.toBot')}
                    </button>
                  </>
                )}
              </div>
            )}
            {slash && (
              <div className="dc-slash" role="listbox" aria-label={t('docs.editor.blocks')} style={{ left: slash.left, top: slash.top + 6 }} onMouseDown={(e) => e.preventDefault()}>
                <div className="dc-slash-label">{slashItems.length ? t('docs.editor.basicBlocks') : t('docs.editor.noBlock')}</div>
                {slashItems.map((it, i) => (
                  <div key={it.kind} role="option" aria-selected={i === slashAt} className="dc-slash-item" onMouseEnter={() => setSlashAt(i)} onClick={() => pickSlashRef.current(it.kind, slash)}>
                    <span className="dc-slash-ico">{it.ico}</span>
                    <span className="dc-slash-text">
                      <b>{t(it.titleKey)}</b>
                      <span>{t(it.descKey)}</span>
                    </span>
                    <span className="dc-slash-md">{it.md}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {panel && !(conflict && compare) && (
          <DocPanel
            tab={panel}
            onTab={setPanel}
            onClose={() => setPanel(null)}
            path={path}
            versions={versions}
            names={names}
            preview={preview}
            onPreview={setPreview}
            onRestore={(v) => void restore(v)}
            onOpenDoc={onOpenDoc}
            onOpenFile={onOpenDoc}
          />
        )}
      </div>
      {more && <PopMenu x={more.x} y={more.y} width={240} items={moreItems} onClose={() => setMore(null)} label={t('docs.list.more')} />}
      {blockMenu && (
        <PopMenu
          x={blockMenu.x}
          y={blockMenu.y}
          width={200}
          label={t('docs.editor.blockType')}
          onClose={() => setBlockMenu(null)}
          items={BLOCK_MENU.map((it) => ({ label: t(it.titleKey), ico: it.ico, onSelect: () => engine.current?.applyBlock(it.kind) }))}
        />
      )}
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) void uploadImages(files, null)
        }}
      />
      {state === 'error' && !engine.current && (
        <button type="button" className="dc-btn" onClick={onClose}>
          {t('docs.editor.back')}
        </button>
      )}
    </div>
  )
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
