// A document on the phone: the desktop's engine (Milkdown) and its saving (useDocFile), with what the phone needs
// around them: drafts kept on the phone while the link is down, a save at once when the page is hidden, a toolbar
// above the keyboard and a ⋯ sheet. `embed` is the writing surface alone, for the iPhone app's WebView: the app draws
// the rest natively, drives it through `window.nissoDoc` and hears of every change by `ReactNativeWebView.postMessage`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, MoreHorizontal } from 'lucide-react'
import type { DocVersion } from '../../../shared/docs'
import { DOC_EMOJIS, isDocPath } from '../../../shared/docs'
import type { Place } from '../../../shared/files'
import type { Lang } from '../../../shared/i18n'
import { patchFrontMatter, splitFrontMatter } from '../../../shared/markdown'
import { useBotNames, useBots } from '../../hooks/useBotNames'
import { useT } from '../../i18n/I18nProvider'
import { useNav } from '../../shell/Nav'
import { errorText } from '../../ui/errorText'
import { ConflictView } from '../../docs/ConflictView'
import { DocPanel, type PanelTab } from '../../docs/DocPanel'
import { eolOf } from '../../docs/blocks'
import { splitTitle } from '../../docs/DocEditor'
import { DocEngine } from '../../docs/engine'
import { authorLabel, baseName, COVER_NAMES, coverCss, coverName, isCoverImage, printableDoc, stemOf, whenLabel } from '../../docs/format'
import { SharePopover } from '../../docs/SharePopover'
import { useDocFile, type DraftStore, type SaveState } from '../../docs/useDocFile'
import { onFlush } from '../flush'
import { useKeyboardInset } from '../keyboard'
import { DocToolbar, editCommand, NO_TOOLS, toolState, type ToolState } from './DocToolbar'
import { DocSheet } from './DocSheet'
import { pageDrafts } from './drafts'
import { MoveSheet, placeOf } from './MoveSheet'
import '../../docs/docs.css'

/** A photo is made at most this wide before it is sent (it travels base64 in a 25 MB body). */
export const MAX_PHOTO_WIDTH = 2048
const AUTOSAVE_MS = 1000
const EMOJIS = DOC_EMOJIS

/** What the embedded editor tells the app on every change. */
export interface DocMessage {
  kind: 'doc'
  state: SaveState
  title: string
  error: string | null
  editing: string | null
  conflict: boolean
  /** When the open conflict was raised: a new value each time one is raised (the app asks again); null without one. */
  conflictAt: number | null
  /** Something the app should show: a photo that could not be saved, no room on the phone for a draft; null otherwise. */
  notice: string | null
  inTable: boolean
  /** In the table's header row: no row goes above it, and it is not deleted alone. */
  tableHead: boolean
  /** The cursor's block is the first / the last (it cannot move further up / down). */
  first: boolean
  last: boolean
  marks: string[]
  canUndo: boolean
  canRedo: boolean
  draft: { at: number } | null
  /** Where the document went on the Mac (the app opens it there); null while it is where it was. */
  movedTo: string | null
  /** Moved or deleted on the Mac with no new place known: read-only, nothing more is saved. */
  gone: boolean
}

/** What the app calls in the embedded editor. */
export interface NissoDoc {
  run(cmd: string): Promise<void>
  image(name: string, base64: string): Promise<void>
}

declare global {
  interface Window {
    nissoDoc?: NissoDoc
    ReactNativeWebView?: { postMessage(message: string): void }
  }
}

type LinkFn = (cb: (s: 'up' | 'down') => void) => () => void
const bridgeLink = (): LinkFn | undefined => (window as unknown as { __nissoBridge?: { onLink?: LinkFn } }).__nissoBridge?.onLink

/** At most MAX_PHOTO_WIDTH wide; the picture itself when it is narrower, or cannot be drawn here. */
export async function shrinkPhoto(file: File): Promise<{ bytes: Uint8Array; name: string }> {
  const name = file.name || 'photo.jpg'
  const original = async () => ({ bytes: new Uint8Array(await file.arrayBuffer()), name })
  if (typeof createImageBitmap !== 'function' || !/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type)) return original()
  try {
    const bmp = await createImageBitmap(file)
    if (bmp.width <= MAX_PHOTO_WIDTH) {
      bmp.close()
      return original()
    }
    const canvas = document.createElement('canvas')
    canvas.width = MAX_PHOTO_WIDTH
    canvas.height = Math.round((bmp.height * MAX_PHOTO_WIDTH) / bmp.width)
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
    bmp.close()
    const png = file.type === 'image/png'
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, png ? 'image/png' : 'image/jpeg', 0.88))
    if (!blob) return original()
    return { bytes: new Uint8Array(await blob.arrayBuffer()), name: `${stemOf(name)}.${png ? 'png' : 'jpg'}` }
  } catch {
    return original()
  }
}

const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64.replace(/^data:[^,]*,/, '')), (c) => c.charCodeAt(0))

type Sheet = null | 'menu' | PanelTab | 'rename' | 'icon' | 'cover' | 'share' | 'move'

interface Props {
  path: string
  /** The writing surface alone (the iPhone app's WebView). */
  embed?: boolean
  onBack?(): void
  /** Another document, from the links. */
  onOpenDoc?(path: string): void
  /** Renamed here: the screen goes on under the new path. */
  onRenamed?(path: string): void
  /** Where drafts are kept; the page's own storage by default. */
  drafts?: DraftStore
  /** The link to the machine; the bridge client's by default. */
  onLink?: LinkFn
}

export function DocScreen({ path, embed = false, onBack, onOpenDoc, onRenamed, drafts: store, onLink }: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nav = useNav()
  const names = useBotNames()
  const bots = useBots()
  useKeyboardInset()
  const mount = useRef<HTMLDivElement>(null)
  const engine = useRef<DocEngine | null>(null)
  const [fm, setFm] = useState('')
  const [title, setTitle] = useState('')
  const titleLine = useRef<{ line: string | null; title: string; gap: string }>({ line: null, title: '', gap: '' })
  const bom = useRef('')
  const eol = useRef<'\n' | '\r\n'>('\n')
  const [tools, setTools] = useState<ToolState>(NO_TOOLS)
  const [versions, setVersions] = useState<DocVersion[]>([])
  const [preview, setPreview] = useState<DocVersion | null>(null)
  const [sheet, setSheet] = useState<Sheet>(null)
  const [compare, setCompare] = useState(false)
  const [localError, setError] = useState<string | null>(null)
  const [upload, setUpload] = useState<string | null>(null)
  /** The last photo that could not be saved (told to the app). */
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [full, setFull] = useState(false)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  /** Moved away or deleted on the Mac while open. */
  const [gone, setGone] = useState(false)
  const [movedTo, setMovedTo] = useState<string | null>(null)
  const [place, setPlace] = useState<Place | null>(null)
  const pathRef = useRef(path)
  pathRef.current = path

  const fmData = useMemo(() => splitFrontMatter(fm).data, [fm])
  const icon = typeof fmData.icon === 'string' ? fmData.icon : undefined
  const cover = typeof fmData.cover === 'string' ? fmData.cover : undefined
  const fallbackTitle = typeof fmData.title === 'string' ? fmData.title : stemOf(baseName(path))

  // ---- drafts: a full storage says so ----
  const base = useMemo(() => store ?? pageDrafts(), [store])
  const drafts = useMemo<DraftStore>(
    () => ({
      get: (p) => base.get(p),
      drop: (p) => base.drop(p),
      clear: () => base.clear(),
      put: (p, d) => {
        try {
          base.put(p, d)
          setFull(false)
        } catch (e) {
          setFull(true)
          throw e
        }
      }
    }),
    [base]
  )

  // ---- composing the file (as the desktop's editor does: BOM, line ending, front matter and title kept) ----
  const fmRef = useRef(fm)
  fmRef.current = fm
  const titleRef = useRef(title)
  titleRef.current = title
  const compose = useCallback((): string => {
    const body = engine.current ? engine.current.markdown() : ''
    const tt = titleRef.current.trim()
    const tl = titleLine.current
    const nl = eol.current
    let head = ''
    if (tl.line !== null) head = tt === tl.title ? tl.line + tl.gap : tt ? `# ${tt}${nl}${tl.gap || nl}` : ''
    else if (tt && tt !== tl.title) head = `# ${tt}${nl}${nl}`
    return bom.current + fmRef.current + head + body
  }, [])

  const apply = useCallback(async (full: string) => {
    bom.current = full.startsWith('\uFEFF') ? '\uFEFF' : ''
    const text = bom.current ? full.slice(1) : full
    eol.current = eolOf(text)
    const f = splitFrontMatter(text)
    const tl = splitTitle(f.body)
    setFm(f.raw)
    fmRef.current = f.raw
    titleLine.current = { line: tl.line, title: tl.title, gap: tl.gap }
    const shown = tl.line !== null ? tl.title : ''
    setTitle(shown)
    titleRef.current = shown
    await engine.current?.load(tl.rest)
  }, [])

  const refreshVersions = useCallback(() => {
    window.nisso
      .docVersions(pathRef.current)
      .then(setVersions)
      .catch(() => undefined)
  }, [])

  const link = useMemo(() => onLink ?? bridgeLink(), [onLink])
  // Moved on the Mac: what is typed is saved there first, then the screen goes on under the new path.
  const flushLater = useRef<() => Promise<void>>(async () => undefined)
  const onMoved = (to: string | null) => {
    if (to === null) {
      setGone(true)
      setSheet(null)
      return
    }
    setMovedTo(to)
    void flushLater
      .current()
      .catch(() => undefined)
      .finally(() => onRenamed?.(to))
  }
  const doc = useDocFile(path, { compose, onLoad: (text) => apply(text), drafts, onLink: link, autosaveMs: AUTOSAVE_MS, onVersions: refreshVersions, onMoved })
  flushLater.current = doc.flush
  const { state, editing, conflict, changed } = doc

  // A document outside the document folders is opened read-only by the Mac, with its sentence (docs.outside).
  // While a draft from before is offered, nothing can be typed over it until it is kept or dropped.
  const writable = doc.writable && !doc.draft
  const writableRef = useRef(writable)
  writableRef.current = writable

  // ---- engine ----
  const refreshTools = useCallback(() => {
    setTools((prev) => {
      const next = toolState(engine.current?.view ?? null)
      return JSON.stringify(prev) === JSON.stringify(next) ? prev : next
    })
  }, [])
  useEffect(() => {
    const root = mount.current
    if (!root) return
    const e = new DocEngine(root, {
      onChange: () => {
        changed()
        refreshTools()
      },
      onSlash: () => undefined,
      onSlashKey: () => false,
      onSelection: () => refreshTools(),
      onHover: () => undefined,
      resolveImage: (src) => window.nisso.docImage(pathRef.current, src),
      onImageFiles: (files, pos) => void uploadPhotos(files, pos),
      placeholder: t('docs.phone.placeholder'),
      imageLocation: (src) => i18n.t('docs.editor.imageSavedAt', { path: src })
    })
    engine.current = e
    e.setEditable(false)
    return () => {
      e.destroy()
      engine.current = null
    }
  }, [path]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    engine.current?.setEditable(writable)
    refreshTools()
  }, [writable, refreshTools])
  useEffect(() => {
    if (!conflict) setCompare(false)
  }, [conflict])

  // ---- hidden, left or put away by the app: saved at once ----
  const flushRef = useRef(doc.flush)
  flushRef.current = doc.flush
  useEffect(() => {
    const now = () => void flushRef.current().catch(() => undefined)
    const onHide = () => {
      if (document.visibilityState === 'hidden') now()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', now)
    const off = onFlush(() => flushRef.current())
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', now)
      off()
    }
  }, [])

  // Cover picture (a relative path in front matter).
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
  async function uploadPhotos(files: File[], pos: number | null) {
    setPhotoError(null)
    for (const f of files) {
      setUpload(f.name || t('docs.imageFallbackAlt'))
      try {
        const { bytes, name } = await shrinkPhoto(f)
        const src = await window.nisso.docSaveImage(pathRef.current, bytes, name)
        engine.current?.insertImage(src, stemOf(name), pos)
      } catch (e) {
        const msg = errorText(e)
        setError(msg)
        setPhotoError(msg)
      }
    }
    setUpload(null)
  }

  const setMeta = (patch: Record<string, string | null>) => {
    if (!writable) return
    const next = patchFrontMatter(fm, patch)
    setFm(next)
    fmRef.current = next
    changed()
  }

  const run = async (cmd: string): Promise<void> => {
    const [name, arg] = [cmd.split(':')[0], cmd.split(':').slice(1).join(':')]
    if (name === 'flush') return doc.flush()
    if (name === 'settle' && (arg === 'mine' || arg === 'theirs')) return doc.settle(arg)
    if (name === 'draft' && (arg === 'keep' || arg === 'drop')) return doc.takeDraft(arg === 'keep')
    // Dictated words, at the cursor, as one undo step; nothing in a read-only document.
    if (name === 'text') {
      if (arg && insertDictated(arg)) refreshTools()
      return
    }
    // Nothing is changed where nothing can be typed (read-only, gone, or a draft from before still offered).
    if (!writable) return
    if (editCommand(engine.current, cmd)) refreshTools()
  }
  const runRef = useRef(run)
  runRef.current = run

  const insertDictated = (text: string): boolean => {
    const e = engine.current
    if (!e || !writable) return false
    e.insertText(text)
    return true
  }

  const rename = async () => {
    const name = newName.trim()
    setSheet(null)
    if (!name || name === baseName(path)) return
    try {
      await doc.flush()
      const to = await window.nisso.docRename(path, name)
      onRenamed?.(to)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const move = async (dest: string) => {
    setSheet(null)
    try {
      await doc.flush()
      const [to] = await window.nisso.docMove([path], dest)
      if (to) onRenamed?.(to)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const openMove = () => {
    window.nisso
      .docsPlaces()
      .then((ps) => {
        const p = placeOf(ps, path)
        if (!p) return
        setPlace(p)
        setSheet('move')
      })
      .catch((e) => setError(errorText(e)))
  }

  const trash = async () => {
    await doc.flush()
    await window.nisso.docTrash([path])
    try {
      drafts.drop(path)
    } catch {
      /* nothing kept */
    }
    setSheet(null)
    onBack?.()
  }

  const makePdf = async () => {
    await doc.flush().catch(() => undefined)
    const body = mount.current?.querySelector('.doc-prose')?.innerHTML ?? ''
    return window.nisso.docPdf(path, printableDoc(title || fallbackTitle, icon, body))
  }

  // ---- what is shown ----
  const shownTitle = title || fallbackTitle
  const readOnly = doc.readOnly === null ? null : doc.readOnly || t('docs.editor.readOnlyDefault')
  const error = localError ?? doc.error
  const status = statusText(state, doc.writable, t)
  const theirName = conflict ? authorLabel(conflict.author, names, t) : ''
  const coverBg = coverUrl ? `center / cover no-repeat url("${coverUrl}")` : coverCss(cover)

  // ---- embedded: tell the app, and take its commands ----
  const last = useRef('')
  const message: DocMessage = {
    kind: 'doc',
    state,
    title: shownTitle,
    error: error ?? readOnly,
    editing,
    conflict: !!conflict,
    conflictAt: conflict ? doc.conflictAt : null,
    notice: full ? t('docs.phone.full') : photoError,
    inTable: tools.inTable,
    tableHead: tools.tableHead,
    first: tools.first,
    last: tools.last,
    marks: tools.marks,
    canUndo: tools.canUndo,
    canRedo: tools.canRedo,
    draft: doc.draft ? { at: doc.draft.at } : null,
    movedTo,
    gone
  }
  const said = JSON.stringify(message)
  useEffect(() => {
    if (!embed || said === last.current) return
    last.current = said
    window.ReactNativeWebView?.postMessage(said)
  }, [embed, said])
  useEffect(() => {
    if (!embed) return
    const api: NissoDoc = {
      run: (cmd) => runRef.current(String(cmd)),
      image: async (name, b64) => {
        if (!writableRef.current) return
        const bytes = fromBase64(String(b64))
        await uploadPhotos([new File([bytes as BlobPart], String(name) || 'photo.jpg')], null)
      }
    }
    window.nissoDoc = api
    return () => {
      if (window.nissoDoc === api) delete window.nissoDoc
    }
  }, [embed]) // eslint-disable-line react-hooks/exhaustive-deps

  const surface = (
    <div className="m-doc-scroll">
      {!embed && (
        <>
          {doc.draft && (
            <div className="dc-banner m-doc-banner" role="alert">
              <div className="dc-banner-text">
                <b>{t('docs.phone.draft', { time: whenLabel(doc.draft.at, t, lang) })}</b>
              </div>
              <button type="button" className="m-btn m-btn-primary" onClick={() => void doc.takeDraft(true)}>
                {t('docs.phone.draftKeep')}
              </button>
              <button type="button" className="m-btn" onClick={() => void doc.takeDraft(false)}>
                {t('docs.phone.draftDrop')}
              </button>
            </div>
          )}
          {conflict && (
            <div className="dc-banner m-doc-banner" role="alert">
              <div className="dc-banner-text">
                <b>{conflict.author && conflict.author !== '?' ? t('docs.editor.conflict.savedBy', { name: theirName }) : t('docs.editor.conflict.changedOnDisk')}</b>
                <span>{t('docs.phone.conflictBody', { stash: t('docs.stashLabel') })}</span>
              </div>
              <button type="button" className="m-btn" onClick={() => void doc.settle('mine')}>
                {t('docs.editor.conflict.keepMine')}
              </button>
              <button type="button" className="m-btn" onClick={() => void doc.settle('theirs')}>
                {t('docs.phone.keepTheirs')}
              </button>
              <button type="button" className="m-btn" aria-pressed={compare} onClick={() => setCompare(!compare)}>
                {compare ? t('docs.editor.conflict.closeCompare') : t('docs.conflict.label')}
              </button>
            </div>
          )}
          {readOnly && (
            <div className="dc-banner m-doc-banner" role="status">
              <div className="dc-banner-text">
                <b>{readOnly}</b>
                {!gone && <span>{t('docs.editor.readOnlyNote')}</span>}
              </div>
              {gone && !embed && (
                <button type="button" className="m-btn" onClick={onBack}>
                  {t('docs.phone.backToList')}
                </button>
              )}
            </div>
          )}
          {full && (
            <p className="dc-error" role="alert">
              {t('docs.phone.full')}
            </p>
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
          {conflict && compare && <ConflictView conflict={conflict} names={names} onCancel={() => setCompare(false)} onSave={(text) => void doc.merge(text)} />}
        </>
      )}
      <div hidden={!!(conflict && compare && !embed)}>
        {coverBg && <div className="dc-cover m-doc-cover" style={{ background: coverBg }} />}
        <article className={`dc-doc m-doc-page${coverBg ? ' has-cover' : ''}`}>
          {icon && (
            <span className="dc-doc-icon" aria-hidden="true">
              {icon}
            </span>
          )}
          <input
            className="dc-doc-title"
            aria-label={t('docs.editor.titleLabel')}
            value={title}
            placeholder={fallbackTitle}
            readOnly={!writable}
            onChange={(e) => {
              if (!writable) return
              setTitle(e.target.value)
              titleRef.current = e.target.value
              changed()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                engine.current?.focus()
              }
            }}
          />
          <div className="dc-body" ref={mount} />
          {upload && (
            <p className="m-muted" role="status">
              {t('docs.editor.uploading', { name: upload })}
            </p>
          )}
        </article>
      </div>
    </div>
  )

  if (embed) return <div className="m-doc is-embed">{surface}</div>

  const sheetTitle: Record<Exclude<Sheet, null>, string> = {
    menu: shownTitle,
    history: t('docs.panel.history'),
    links: t('docs.panel.links'),
    rename: t('docs.menu.rename'),
    icon: t('docs.editor.icon'),
    cover: t('docs.phone.cover'),
    share: t('docs.share.label'),
    move: t('docs.phone.move')
  }
  return (
    <div className="m-doc">
      <header className="m-bar">
        <button type="button" className="m-back" aria-label={t('mobile.back')} onClick={onBack}>
          <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
        </button>
        <div className="m-doc-head">
          <span className="m-doc-title">
            {icon && `${icon} `}
            {shownTitle}
          </span>
          {status && <span className={`m-doc-state${state === 'conflict' || state === 'offline' ? ' is-warn' : state === 'error' ? ' is-bad' : ''}`}>{status}</span>}
        </div>
        <button type="button" className="m-bar-btn" aria-label={t('docs.list.more')} aria-haspopup="dialog" onClick={() => setSheet('menu')}>
          <MoreHorizontal size={22} aria-hidden="true" />
        </button>
      </header>
      {editing && state !== 'conflict' && (
        <p className="m-doc-editing" role="status">
          {t('docs.phone.editing', { bot: names(editing) })}
        </p>
      )}
      {surface}
      {writable && !(conflict && compare) && (
        <DocToolbar tools={tools} run={(cmd) => void run(cmd)} onPhoto={(files) => void uploadPhotos(files, null)} place={`doc:${path}`} insertDictated={insertDictated} />
      )}
      {sheet === 'move' && place && <MoveSheet paths={[path]} place={place} onCancel={() => setSheet('menu')} onMove={(dest) => void move(dest)} />}
      {sheet && sheet !== 'move' && (
        <section className="m-sheet m-doc-sheet" role="dialog" aria-label={sheetTitle[sheet]}>
          <header className="m-sheet-head">
            <button type="button" className="m-back" aria-label={t('mobile.back')} onClick={() => setSheet(sheet === 'menu' ? null : 'menu')}>
              <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <span className="m-sheet-title">{sheetTitle[sheet]}</span>
          </header>
          <div className="m-sheet-body">
            {sheet === 'menu' && (
              <DocSheet
                name={baseName(path)}
                writable={writable}
                pdfName={`${stemOf(baseName(path))}.pdf`}
                makePdf={makePdf}
                onTrash={trash}
                onOpen={(to) => {
                  if (to === 'rename') setNewName(baseName(path))
                  if (to === 'move') openMove()
                  else setSheet(to)
                }}
              />
            )}
            {(sheet === 'history' || sheet === 'links') && (
              <DocPanel
                tab={sheet}
                onTab={setSheet}
                onClose={() => setSheet(null)}
                path={path}
                versions={versions}
                names={names}
                preview={preview}
                onPreview={setPreview}
                onRestore={(v) => {
                  setSheet(null)
                  void doc.restore(v.id)
                }}
                onOpenDoc={(p) => {
                  setSheet(null)
                  onOpenDoc?.(p)
                }}
                onOpenFile={(p) => {
                  setSheet(null)
                  if (isDocPath(p)) onOpenDoc?.(p)
                  else nav.openFile(p)
                }}
              />
            )}
            {sheet === 'rename' && (
              <form
                className="m-doc-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void rename()
                }}
              >
                <input className="m-doc-input" aria-label={t('docs.list.newName')} autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} />
                <button type="submit" className="m-btn m-btn-primary">
                  {t('docs.menu.rename')}
                </button>
              </form>
            )}
            {sheet === 'icon' && (
              <div className="m-doc-emoji">
                {EMOJIS.map((e) => (
                  <button
                    key={e}
                    type="button"
                    aria-pressed={icon === e}
                    onClick={() => {
                      setMeta({ icon: e })
                      setSheet(null)
                    }}
                  >
                    {e}
                  </button>
                ))}
                {icon && (
                  <button
                    type="button"
                    className="m-btn"
                    onClick={() => {
                      setMeta({ icon: null })
                      setSheet(null)
                    }}
                  >
                    {t('docs.editor.remove')}
                  </button>
                )}
              </div>
            )}
            {sheet === 'cover' && (
              <div className="m-doc-form">
                <button type="button" className="m-btn" onClick={() => setMeta({ cover: COVER_NAMES[(COVER_NAMES.indexOf(coverName(cover) ?? '') + 1) % COVER_NAMES.length] })}>
                  {coverBg ? t('docs.editor.changeCover') : t('docs.phone.addCover')}
                </button>
                {coverBg && (
                  <button type="button" className="m-btn" onClick={() => setMeta({ cover: null })}>
                    {t('docs.editor.remove')}
                  </button>
                )}
              </div>
            )}
            {sheet === 'share' && (
              <SharePopover
                bots={bots}
                initial={editing ?? undefined}
                onCancel={() => setSheet(null)}
                onGo={async (bot, msg) => {
                  setSheet(null)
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
          </div>
        </section>
      )}
    </div>
  )
}

function statusText(state: SaveState, writable: boolean, t: (k: string) => string): string {
  switch (state) {
    case 'saved':
      return t('docs.editor.status.saved')
    case 'saving':
      return t('docs.editor.status.saving')
    case 'dirty':
      return t('docs.editor.status.dirty')
    case 'offline':
      return t('docs.phone.offline')
    case 'conflict':
      return t('docs.phone.status.conflict')
    case 'error':
      return writable ? t('docs.editor.status.saveFailed') : t('docs.editor.status.openFailed')
    case 'readonly':
      return t('docs.editor.status.readonly')
    default:
      return ''
  }
}

