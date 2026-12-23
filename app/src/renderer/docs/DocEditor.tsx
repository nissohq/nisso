import { isOnMac } from '../mobile/platform'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
// The document editor: header (crumbs, save state, bot presence, ★, Share with the bot, panel, ⋯), cover + icon,
// title, the Milkdown body (slash menu, selection toolbar, block handle, image paste/drop), autosave guarded by the
// file hash, live reload of a bot's change (changed blocks highlighted), the conflict flow and the right panel.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DOC_EMOJIS, USER_AUTHOR, type DocVersion } from '../../shared/docs'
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
import { ConflictView, possessive } from './ConflictView'
import { DocPanel, type PanelTab } from './DocPanel'
import { eolOf } from './blocks'
import { DocEngine, filterSlash, SLASH_ITEMS, type HoverBlock, type SelectionBox, type SlashState } from './engine'
import { authorLabel, baseName, COVER_NAMES, coverCss, coverName, historyVerb, isCoverImage, printableDoc, stemOf, whenLabel } from './format'
import { AuthorDot, PopMenu, type MenuEntry } from './parts'
import { SharePopover } from './SharePopover'
import { useDocFile, type LoadFrom } from './useDocFile'

interface Props {
  path: string
  place: Place | null
  favorite: boolean
  onFavorite(on: boolean): void
  onCrumb(path: string): void
  onClose(): void
  onOpenDoc(path: string): void
  /** The document was moved elsewhere (on the phone, or by a bot): the editor goes on under its new path. */
  onMoved?(path: string): void
  /** Whether the folder tree beside the editor is shown; the toggle sits at the start of the header. */
  sideOpen?: boolean
  onToggleSide?(): void
}

/** Above this size a live bot change is not diffed block by block for the highlight (keeps the UI responsive). */
const HIGHLIGHT_MAX = 200_000

const PANEL_KEY = 'nisso.docs.panel'
const EMOJIS = DOC_EMOJIS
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

export function DocEditor({ path, place, favorite, onFavorite, onCrumb, onClose, onOpenDoc, onMoved, sideOpen, onToggleSide }: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const clock = (ms: number) => formatTime(new Date(ms), lang)
  const nav = useNav()
  const host = usePaneHost()
  const names = useBotNames()
  const bots = useBots()
  const mount = useRef<HTMLDivElement>(null)
  const engine = useRef<DocEngine | null>(null)
  const [localError, setError] = useState<string | null>(null)
  const [fm, setFm] = useState('')
  const [title, setTitle] = useState('')
  const titleLine = useRef<{ line: string | null; title: string; gap: string }>({ line: null, title: '', gap: '' })
  const [words, setWords] = useState(0)
  const [versions, setVersions] = useState<DocVersion[]>([])
  const [panel, setPanel] = useState<PanelTab | null>(() => {
    const v = window.localStorage.getItem(PANEL_KEY)
    return v === 'none' ? null : v === 'links' ? 'links' : 'history'
  })
  const [share, setShare] = useState<{ quote?: string } | null>(null)
  const [more, setMore] = useState<{ x: number; y: number } | null>(null)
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
  const pathRef = useRef(path)
  const movedRef = useRef(onMoved)
  movedRef.current = onMoved
  pathRef.current = path
  /** A leading BOM and the line ending of the loaded text (written back as they were). */
  const bom = useRef('')
  const eol = useRef<'\n' | '\r\n'>('\n')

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

  const apply = useCallback(async (full: string, from?: LoadFrom) => {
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
    await engine.current?.load(t.rest)
    setWords(wordCount(text))
    if (from && from.author && full.length <= HIGHLIGHT_MAX) {
      const { before, author } = from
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
  const doc = useDocFile(path, {
    compose,
    onLoad: (text, _why, from) => apply(text, from),
    onVersions: refreshVersions,
    onSaved: (text) => setWords(wordCount(text)),
    onMoved: (to) => {
      if (to !== null) movedRef.current?.(to)
    },
    keepWhenGone: true
  })
  const { state, editing, conflict, mtime, changed } = doc
  const error = localError ?? doc.error
  const writable = doc.writable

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
    return () => {
      e.destroy()
      engine.current = null
    }
  }, [path]) // eslint-disable-line react-hooks/exhaustive-deps

  // Editable once the document is open for editing; a conflict resolved closes the comparison.
  useEffect(() => {
    engine.current?.setEditable(writable)
  }, [writable])
  useEffect(() => {
    if (!conflict) setCompare(false)
  }, [conflict])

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
    if (!doc.writable) return
    const next = patchFrontMatter(fm, patch)
    setFm(next)
    fmRef.current = next
    changed()
  }

  const resolveMine = () => doc.settle('mine')
  const resolveTheirs = () => doc.settle('theirs')
  const resolveMerged = (text: string) => doc.merge(text)
  const restore = (v: DocVersion) => doc.restore(v.id)

  const exportPdf = async () => {
    const body = mount.current?.querySelector('.doc-prose')?.innerHTML ?? ''
    const docTitle = title || fallbackTitle
    const html = printableDoc(docTitle, icon, body)
    await window.nisso.docExportPdf(path, html).catch((e) => setError(errorText(e)))
  }

  const moreItems: MenuEntry[] = [
    {
      label: t('docs.editor.openRaw'),
      ico: '¶',
      onSelect: () => host.open({ kind: 'file', path, title: baseName(path) }, { newColumn: false })
    },
    ...(isOnMac()
      ? [
          { label: t('docs.editor.exportPdf'), ico: '⤓', onSelect: () => void exportPdf() },
          { label: t('docs.menu.reveal'), ico: '◳', onSelect: () => void window.nisso.revealInFinder(path) }
        ]
      : []),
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
        : state === 'dirty' || state === 'offline'
          ? t('docs.editor.status.dirty')
          : state === 'error'
            ? writable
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
  const canEdit = writable
  const readOnly = doc.readOnly === null ? null : doc.readOnly || t('docs.editor.readOnlyDefault')
  const insertDictated = (text: string): boolean => {
    const e = engine.current
    if (!e || !doc.writable) return false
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
                await doc.flush()
                await window.nisso.docShare(path, bot)
                doc.setEditing(bot)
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
              <button
                type="button"
                className="dc-link"
                onClick={() => {
                  setError(null)
                  doc.clearError()
                }}
              >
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
                  if (!doc.writable) return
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

