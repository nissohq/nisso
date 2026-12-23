// Documents (route `files`): place/folder browser with favourites, a folder tree with drag-and-drop moves,
// List | Grid, multi-select, row menu, move dialog. Files open here, on the page: .md in the editor (DocEditor), the
// rest in the preview. A tab beside the page is only the row menu's "Open in a new tab".
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { ChevronLeft, PanelLeftClose, PanelLeftOpen, Plus } from 'lucide-react'
import type { DocEntry, DocListing } from '../../shared/docs'
import { DOCS_PLACE_LABEL, isDocPath, phoneMayWrite as mayWriteIn, within } from '../../shared/docs'
import type { DirEntry, Place } from '../../shared/files'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { DocsPhoneBar } from './DocsPhoneBar'
import { isMobile, isOnMac, isVpsView } from '../mobile/platform'
import { TrashConfirm } from '../mobile/docs/DocSheet'
import { MoveSheet } from '../mobile/docs/MoveSheet'
import type { ProjectView } from '../../shared/projects'
import { useProjects } from '../projects/useProjects'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { errorText } from '../ui/errorText'
import { FileViewer } from '../viewers/FileViewer'
import { DocEditor } from './DocEditor'
import { displayName, DocsList } from './DocsList'
import { DocsSidebar, type TreeRow } from './DocsSidebar'
import { baseName, parentOf, rememberedMeta, rememberMeta } from './format'
import { MoveDialog } from './MoveDialog'
import { PopMenu, type MenuEntry } from './parts'
import { SharePopover } from './SharePopover'
import './docs.css'

const EDITOR_SIDE_KEY = 'nisso.docs.editorSide'

const KEY = 'nisso.docs.v1'
const MAX_EXPANDED = 80

interface Saved {
  place?: string
  folder?: string
  expanded: string[]
  showHidden: boolean
  view: 'list' | 'grid'
  doc?: string
}

function load(): Saved {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) ?? 'null')
    if (v && typeof v === 'object')
      return {
        place: typeof v.place === 'string' ? v.place : undefined,
        folder: typeof v.folder === 'string' ? v.folder : undefined,
        expanded: Array.isArray(v.expanded) ? v.expanded.filter((x: unknown) => typeof x === 'string').slice(-MAX_EXPANDED) : [],
        showHidden: v.showHidden === true,
        view: v.view === 'grid' ? 'grid' : 'list',
        doc: typeof v.doc === 'string' ? v.doc : undefined
      }
  } catch {
    /* no storage / bad JSON */
  }
  return { expanded: [], showHidden: false, view: 'list' }
}


export interface Toast {
  text: string
  undo?: () => void
  bad?: boolean
}

/** `onOpenDoc`: the phone opens a Markdown file on a screen of its own. */
export function DocsPage({ onOpenDoc }: { onOpenDoc?(path: string): void } = {}) {
  const { t } = useT()
  const mobile = isMobile()
  const nav = useNav()
  const host = usePaneHost()
  const names = useBotNames()
  const saved = useRef(load()).current
  const [places, setPlaces] = useState<Place[] | null>(null)
  const [placePath, setPlacePath] = useState<string | undefined>(saved.place)
  const [folder, setFolder] = useState<string | undefined>(saved.folder)
  const [expanded, setExpanded] = useState<string[]>(saved.expanded)
  const [showHidden, setShowHidden] = useState(saved.showHidden && !mobile)
  const [view, setView] = useState<'list' | 'grid'>(saved.view)
  const [doc, setDoc] = useState<string | undefined>(saved.doc)
  const [listing, setListing] = useState<DocListing | null>(null)
  const [dirs, setDirs] = useState<Record<string, { entries: DirEntry[]; error?: string; truncated?: boolean }>>({})
  const [favorites, setFavorites] = useState<string[]>([])
  const [checked, setChecked] = useState<string[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: DocEntry } | null>(null)
  const [moving, setMoving] = useState<string[] | null>(null)
  /** The phone: the entry asked about before it goes to the Trash, and the document being shared with a bot. */
  const [asking, setAsking] = useState<DocEntry | null>(null)
  const [sharing, setSharing] = useState<string | null>(null)
  const bots = useBots()
  const [renaming, setRenaming] = useState<string | null>(null)
  const [newFolder, setNewFolder] = useState(false)
  const [toast, setToast] = useState<Toast | null>(null)
  const [drag, setDrag] = useState<{ paths: string[]; over: string | null } | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ path: string; name: string }[] | null>(null)
  const gen = useRef(0)
  const requested = useRef(new Set<string>())

  // ---- places, prefs ----
  useEffect(() => {
    let live = true
    window.nisso
      .docsPlaces()
      .then((p) => live && setPlaces([...p].sort((a, b) => Number(b.label === DOCS_PLACE_LABEL) - Number(a.label === DOCS_PLACE_LABEL))))
      .catch(() => live && setPlaces([]))
    window.nisso
      .docsPrefs()
      .then((p) => live && setFavorites(p.favorites))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])

  const place = useMemo(() => places?.find((p) => p.path === placePath) ?? places?.find((p) => p.label === DOCS_PLACE_LABEL) ?? places?.[0] ?? null, [places, placePath])
  const homePlace = places?.find((p) => p.label === t('files.places.home'))
  const cur = place && folder && within(folder, place.path) ? folder : place?.path

  useEffect(() => {
    if (!place) return
    try {
      window.localStorage.setItem(KEY, JSON.stringify({ place: place.path, folder: cur, expanded, showHidden, view, doc }))
    } catch {
      /* no storage */
    }
  }, [place, cur, expanded, showHidden, view, doc])

  // ---- the current folder ----
  const reload = useCallback(() => {
    if (!cur) return
    const g = ++gen.current
    window.nisso
      .docsList(cur, showHidden)
      .then((r) => {
        if (g !== gen.current) return
        setListing(r)
        rememberMeta(r.entries.filter((e) => isDocPath(e.name)))
      })
      .catch((e) => g === gen.current && setListing({ entries: [], error: errorText(e) }))
    // The tree's view of this folder changes too.
    requested.current.delete(cur)
    setDirs((d) => {
      const n = { ...d }
      delete n[cur]
      return n
    })
  }, [cur, showHidden])

  useEffect(() => {
    setListing(null)
    setChecked([])
    reload()
  }, [reload])

  // ---- folder tree (lazy) ----
  const fetchDir = useCallback(
    (path: string) => {
      if (requested.current.has(path)) return
      requested.current.add(path)
      window.nisso
        .fsList(path, showHidden)
        .then((r) => setDirs((d) => ({ ...d, [path]: { entries: (r.entries ?? []).filter((e) => e.isDir), error: r.error, truncated: r.truncated } })))
        .catch(() => setDirs((d) => ({ ...d, [path]: { entries: [], error: t('common.unavailable') } })))
    },
    [showHidden]
  )
  const firstHidden = useRef(true)
  useEffect(() => {
    if (firstHidden.current) {
      firstHidden.current = false
      return
    }
    requested.current.clear()
    setDirs({})
  }, [showHidden])

  // The open folder's ancestors are always expanded.
  useEffect(() => {
    if (!place || !cur) return
    const rel = cur === place.path ? [] : cur.slice(place.path.length + 1).split('/')
    const chain = [place.path, ...rel.map((_, i) => `${place.path}/${rel.slice(0, i + 1).join('/')}`)]
    setExpanded((e) => (chain.every((c) => e.includes(c)) ? e : [...e.filter((x) => !chain.includes(x)), ...chain].slice(-MAX_EXPANDED)))
  }, [place, cur])

  useEffect(() => {
    if (!place) return
    fetchDir(place.path)
    const walk = (dir: string) => {
      for (const e of dirs[dir]?.entries ?? []) {
        if (!e.error && expanded.includes(e.path)) {
          fetchDir(e.path)
          walk(e.path)
        }
      }
    }
    walk(place.path)
  }, [place, expanded, dirs, fetchDir])

  const treeRows = useMemo<TreeRow[]>(() => {
    if (!place) return []
    const out: TreeRow[] = []
    const rootOpen = expanded.includes(place.path)
    out.push({ path: place.path, name: place.label, depth: 0, open: rootOpen, leaf: (dirs[place.path]?.entries.length ?? 1) === 0 })
    const walk = (dir: string, depth: number) => {
      for (const e of dirs[dir]?.entries ?? []) {
        const open = expanded.includes(e.path)
        const kids = dirs[e.path]
        out.push({ path: e.path, name: e.name, depth, open, leaf: !!kids && kids.entries.length === 0, error: e.error })
        if (open) walk(e.path, depth + 1)
      }
    }
    if (rootOpen) walk(place.path, 1)
    return out
  }, [place, dirs, expanded])

  const toggle = useCallback((path: string, want?: boolean) => {
    setExpanded((c) => {
      const has = c.includes(path)
      if (want === has) return c
      return has ? c.filter((p) => p !== path) : [...c, path].slice(-MAX_EXPANDED)
    })
  }, [])

  // ---- reveal (useNav().openFile) ----
  const lastReveal = useRef(0)
  useEffect(() => {
    const rv = nav.reveal
    if (!rv || rv.n === lastReveal.current || !places) return
    lastReveal.current = rv.n
    nav.consumeReveal()
    setDoc(rv.folder ? undefined : rv.path)
    const hit = places.filter((p) => within(rv.path, p.path)).sort((a, b) => b.path.length - a.path.length)[0]
    if (!hit) return
    setPlacePath(hit.path)
    setFolder(rv.folder ? rv.path : parentOf(rv.path))
    if (!rv.folder) setCursor(rv.path)
  }, [nav, places])

  // ---- search (file names under the current place) ----
  useEffect(() => {
    const q = query.trim()
    if (!q || mobile) {
      setHits(null)
      return
    }
    let live = true
    const t = setTimeout(() => {
      window.nisso
        .searchFiles(q)
        .then((r) => live && setHits(place ? r.filter((h) => within(h.path, place.path)) : r))
        .catch(() => live && setHits([]))
    }, 180)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [query, place, mobile])

  // ---- actions ----
  const say = (t: Toast) => setToast(t)
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toast.undo ? 8000 : 4500)
    return () => clearTimeout(t)
  }, [toast])

  const fail = (e: unknown) => say({ text: errorText(e), bad: true })

  const [editorSide, setEditorSideState] = useState(() => {
    try {
      return localStorage.getItem(EDITOR_SIDE_KEY) !== '0'
    } catch {
      return true
    }
  })
  const setEditorSide = (on: boolean) => {
    setEditorSideState(on)
    try {
      localStorage.setItem(EDITOR_SIDE_KEY, on ? '1' : '0')
    } catch {
      /* not remembered */
    }
  }

  const goFolder = (p: string) => {
    setFolder(p)
    setDoc(undefined)
    setCursor(null)
    setQuery('')
  }

  // Their folders are in the documents folder, which is the first place.
  const { enabled: hasProjects, projects } = useProjects()
  const docsPlace = places?.find((p) => p.label === DOCS_PLACE_LABEL)
  const projectOf = (path: string): ProjectView | undefined => docsPlace && projects.find((p) => path === `${docsPlace.path}/${p.folder}`)
  const openProjectFolder = async (p: ProjectView) => {
    try {
      const path = await window.nisso.projectFolder(p.id)
      if (!path) throw new Error(t('projects.docs.noFolder'))
      if (docsPlace) setPlacePath(docsPlace.path)
      goFolder(path)
      // It may have been made just now.
      requested.current.clear()
      setDirs({})
    } catch (e) {
      fail(e)
    }
  }

  const pickPlace = (p: Place) => {
    setPlacePath(p.path)
    goFolder(p.path)
  }

  const openEntry = (e: { path: string; name: string; isDir: boolean }) => {
    if (e.isDir) goFolder(e.path)
    else if (mobile && onOpenDoc && isDocPath(e.name)) onOpenDoc(e.path)
    // The phone shows a file in a sheet; here it opens on the page.
    else if (mobile) host.open({ kind: 'file', path: e.path, title: e.name }, { newColumn: false })
    else setDoc(e.path)
  }
  const toggleCheck = (p: string) => setChecked((c) => (c.includes(p) ? c.filter((x) => x !== p) : [...c, p]))

  const setFav = async (path: string, on: boolean) => {
    try {
      setFavorites((await window.nisso.docSetFavorite(path, on)).favorites)
    } catch (e) {
      fail(e)
    }
  }

  const doMove = async (paths: string[], dest: string) => {
    const from = paths.map(parentOf)
    try {
      const moved = await window.nisso.docMove(paths, dest)
      setChecked([])
      setMoving(null)
      reload()
      requested.current.delete(dest)
      setDirs((d) => {
        const n = { ...d }
        delete n[dest]
        return n
      })
      say({
        text: t('docs.page.moved', { count: moved.length, name: baseName(dest) }),
        undo: async () => {
          try {
            for (let i = 0; i < moved.length; i++) await window.nisso.docMove([moved[i]], from[i])
            reload()
            setToast(null)
          } catch (e) {
            fail(e)
          }
        }
      })
    } catch (e) {
      fail(e)
    }
  }

  const doTrash = async (paths: string[]) => {
    try {
      await window.nisso.docTrash(paths)
      setChecked([])
      reload()
      say({ text: t(isVpsView() ? 'docs.page.trashedVps' : 'docs.page.trashed', { count: paths.length }) })
    } catch (e) {
      fail(e)
    }
  }

  const doRename = async (path: string, name: string) => {
    setRenaming(null)
    if (!name.trim() || name === baseName(path)) return
    try {
      await window.nisso.docRename(path, name)
      reload()
    } catch (e) {
      fail(e)
    }
  }

  const doMkdir = async (name: string, parent?: string) => {
    setNewFolder(false)
    if (!name.trim()) return null
    try {
      const p = await window.nisso.docMkdir(parent ?? cur!, name)
      reload()
      return p
    } catch (e) {
      fail(e)
      return null
    }
  }

  const doNewDoc = async () => {
    if (!cur) return
    try {
      const p = await window.nisso.docCreate(cur, t('docs.page.untitled'))
      reload()
      if (mobile && onOpenDoc) onOpenDoc(p)
      else setDoc(p)
    } catch (e) {
      fail(e)
    }
  }

  /**
   * The phone writes only inside the document folders (the bridge marks those places); a favourite or a share elsewhere
   * would be refused, so it is not offered. Places with no mark (an older Mac) offer everything, as before.
   */
  const phoneMayWrite = (p: string): boolean => mayWriteIn(places ?? [], p)

  const menuFor = (e: DocEntry): MenuEntry[] => {
    const fav = favorites.includes(e.path)
    const items: MenuEntry[] = [
      { label: t('docs.menu.open'), ico: '↵', keys: '↵', onSelect: () => openEntry(e) },
      ...(mobile || e.isDir ? [] : [{ label: t('docs.menu.openNewTab'), ico: '⫽', onSelect: () => host.open({ kind: 'file', path: e.path, title: e.name, ...(isDocPath(e.name) ? { edit: true } : {}) }) }])
    ]
    if (mobile) {
      items.push(
        { label: t('docs.menu.rename'), ico: '✎', sep: true, onSelect: () => setRenaming(e.path) },
        { label: t('docs.phone.move'), ico: '→', onSelect: () => setMoving([e.path]) }
      )
      const mayWrite = phoneMayWrite(e.path)
      if (mayWrite) items.push({ label: fav ? t('docs.list.unfavorite') : t('docs.list.favorite'), ico: '★', onSelect: () => void setFav(e.path, !fav) })
      if (mayWrite && !e.isDir && isDocPath(e.name)) items.push({ label: t('docs.share.label'), ico: '↗', onSelect: () => setSharing(e.path) })
    } else {
      items.push(
        { label: t('docs.menu.rename'), ico: '✎', sep: true, onSelect: () => setRenaming(e.path) },
        { label: t('docs.menu.move'), ico: '→', onSelect: () => setMoving([e.path]) },
        { label: fav ? t('docs.list.unfavorite') : t('docs.list.favorite'), ico: '★', onSelect: () => void setFav(e.path, !fav) },
        ...(isOnMac() ? [{ label: t('docs.menu.reveal'), ico: '◳', sep: true, onSelect: () => void window.nisso.revealInFinder(e.path) }] : [])
      )
    }
    items.push({ label: t('docs.menu.copyPath'), ico: '⧉', keys: '⌥⌘C', sep: mobile, onSelect: () => void window.nisso.copyText(e.path) })
    if (e.isDir && !e.error) items.push({ label: t('docs.menu.openAsRoot'), ico: '⌂', onSelect: () => goFolder(e.path) })
    if (!mobile) items.push({ label: t('common.delete'), ico: '⌫', danger: true, sep: true, onSelect: () => void doTrash([e.path]) })
    else items.push({ label: t('docs.phone.delete'), ico: '⌫', danger: true, sep: true, onSelect: () => setAsking(e) })
    return items
  }

  // ---- drag and drop (rows -> tree folders / folder rows) ----
  const ghost = useRef<HTMLElement | null>(null)
  const startDrag = (e: DocEntry, ev: DragEvent) => {
    if (mobile) return
    const paths = checked.includes(e.path) ? checked : [e.path]
    ev.dataTransfer.effectAllowed = 'move'
    ev.dataTransfer.setData('text/plain', paths.join('\n'))
    // The design shows the count next to the target instead of a drag image.
    if (!ghost.current) {
      ghost.current = document.createElement('span')
      ghost.current.style.cssText = 'position:fixed;top:-100px;left:-100px;width:1px;height:1px;opacity:0'
      document.body.append(ghost.current)
    }
    ev.dataTransfer.setDragImage(ghost.current, 0, 0)
    setDrag({ paths, over: null })
  }
  const canDrop = (target: string) => !!drag && drag.paths.every((p) => p !== target && !within(target, p) && parentOf(p) !== target)
  const dropProps = (target: string) => ({
    onDragOver: (ev: DragEvent) => {
      if (!drag || !canDrop(target)) return
      ev.preventDefault()
      ev.dataTransfer.dropEffect = 'move'
      if (drag.over !== target) setDrag({ ...drag, over: target })
    },
    onDragLeave: () => drag?.over === target && setDrag({ ...drag, over: null }),
    onDrop: (ev: DragEvent) => {
      ev.preventDefault()
      const d = drag
      setDrag(null)
      if (d && canDrop(target)) void doMove(d.paths, target)
    }
  })

  // ---- keyboard in the list ----
  // The file search is the Mac's own; on the phone the field narrows the open folder.
  const q = mobile ? query.trim().toLowerCase() : ''
  const entries = (listing?.entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q) || !!e.title?.toLowerCase().includes(q))
  const onListKey = (ev: KeyboardEvent) => {
    if (renaming) return
    const i = entries.findIndex((x) => x.path === cursor)
    const go = (j: number) => {
      const t = entries[Math.max(0, Math.min(entries.length - 1, j))]
      if (t) setCursor(t.path)
    }
    if (ev.key === 'ArrowDown' || (view === 'grid' && ev.key === 'ArrowRight')) {
      ev.preventDefault()
      go(i + 1)
    } else if (ev.key === 'ArrowUp' || (view === 'grid' && ev.key === 'ArrowLeft')) {
      ev.preventDefault()
      go(i < 0 ? 0 : i - 1)
    } else if (ev.key === 'Home') {
      ev.preventDefault()
      go(0)
    } else if (ev.key === 'End') {
      ev.preventDefault()
      go(entries.length - 1)
    } else if (ev.key === 'Enter' && i >= 0) {
      ev.preventDefault()
      openEntry(entries[i])
    } else if (ev.key === ' ' && i >= 0 && !mobile) {
      ev.preventDefault()
      toggleCheck(entries[i].path)
    } else if (ev.key === 'Backspace' && ev.metaKey && !mobile) {
      ev.preventDefault()
      const sel = checked.length ? checked : i >= 0 ? [entries[i].path] : []
      if (sel.length) void doTrash(sel)
    } else if (ev.key === 'Escape' && checked.length) setChecked([])
    else if (ev.key.toLowerCase() === 'c' && ev.metaKey && ev.altKey && i >= 0) void window.nisso.copyText(entries[i].path)
  }

  const onRowClick = (e: DocEntry, ev: MouseEvent) => {
    if (mobile && renaming === e.path) return
    setCursor(e.path)
    if (ev.metaKey && !mobile) toggleCheck(e.path)
    else if (ev.shiftKey && !mobile && cursor) {
      const a = entries.findIndex((x) => x.path === cursor)
      const b = entries.findIndex((x) => x.path === e.path)
      const [lo, hi] = a < b ? [a, b] : [b, a]
      setChecked(entries.slice(lo, hi + 1).map((x) => x.path))
    } else if (mobile) openEntry(e)
  }

  // ---- render ----
  const rel = place && cur && cur !== place.path ? cur.slice(place.path.length + 1).split('/') : []
  const crumbs = place ? [{ label: place.label, path: place.path }, ...rel.map((r, i) => ({ label: r, path: `${place.path}/${rel.slice(0, i + 1).join('/')}` }))] : []
  const title = crumbs.at(-1)
  const tildePath = cur && homePlace && within(cur, homePlace.path) ? `~${cur.slice(homePlace.path.length)}` : cur
  const meta = rememberedMeta()
  const favRows = favorites.map((p) => {
    const isDoc = isDocPath(p)
    const m = meta[p]
    const owner = places?.filter((pl) => within(p, pl.path)).sort((a, b) => b.path.length - a.path.length)[0]
    const relp = owner && p !== owner.path ? p.slice(owner.path.length + 1).split('/').join(' / ') : owner?.label ?? baseName(p)
    return { path: p, isDoc, title: isDoc ? m?.title ?? baseName(p).replace(/\.(md|markdown)$/i, '') : relp, icon: isDoc ? m?.icon ?? '¶' : '▰' }
  })

  const sidebar = (
  <DocsSidebar
    places={places ?? []}
    place={place}
    favorites={favRows}
    rows={treeRows}
    current={cur ?? null}
    query={query}
    onQuery={setQuery}
    onPlace={pickPlace}
    onFolder={goFolder}
    onToggle={toggle}
    onFavorite={(f) => (f.isDoc ? (setFolder(parentOf(f.path)), setDoc(f.path)) : goFolder(f.path))}
    showHidden={showHidden}
    onShowHidden={setShowHidden}
    favSet={favorites}
    projects={hasProjects ? { list: projects.filter((p) => !p.archived), of: projectOf, onOpen: (p) => void openProjectFolder(p) } : undefined}
    drag={drag}
    dropProps={dropProps}
  />
  )

  if (doc && !mobile && !(isDocPath(doc) && (!places || places.some((p) => within(doc, p.path))))) {
    return (
      <div className="dc-page dc-page-editor">
        {editorSide && sidebar}
        <div className="dc-editor">
          <header className="dc-ehead">
            <button type="button" className="dc-icon-btn dc-ehead-side" aria-label={t(editorSide ? 'docs.editor.hideSide' : 'docs.editor.showSide')} aria-pressed={editorSide} onClick={() => setEditorSide(!editorSide)}>
              {editorSide ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
            </button>
            <nav className="dc-ecrumbs" aria-label={t('docs.page.path')}>
              <button type="button" className="dc-crumb" onClick={() => setDoc(undefined)}>
                {title?.label ?? t('docs.page.title')}
              </button>
              <span className="dc-crumb-seg">
                <span aria-hidden="true">›</span>
                <span className="dc-ecrumb-doc">{baseName(doc)}</span>
              </span>
            </nav>
          </header>
          <div className="dc-preview">
            <FileViewer key={doc} path={doc} />
          </div>
        </div>
      </div>
    )
  }

  if (doc && !mobile) {
    return (
      <div className="dc-page dc-page-editor">
        {editorSide && sidebar}
        <DocEditor
          key={doc}
          path={doc}
          place={place}
          favorite={favorites.includes(doc)}
          onFavorite={(on) => void setFav(doc, on)}
          onCrumb={(p) => {
            if (place && within(p, place.path)) goFolder(p)
            else setDoc(undefined)
          }}
          onClose={() => setDoc(undefined)}
          onOpenDoc={(p) => setDoc(p)}
          onMoved={(p) => setDoc(p)}
          sideOpen={editorSide}
          onToggleSide={() => setEditorSide(!editorSide)}
        />
      </div>
    )
  }

  return (
    <div className="dc-page">
      {!mobile && sidebar}
      <section className="dc-main" aria-label={t('docs.page.title')}>
        {mobile && (
          <DocsPhoneBar
            places={places ?? []}
            place={place}
            favorites={favRows}
            crumbs={crumbs}
            query={query}
            onQuery={setQuery}
            onPlace={pickPlace}
            onFolder={goFolder}
            onFavorite={(f) => (f.isDoc ? openEntry({ path: f.path, name: baseName(f.path), isDir: false }) : goFolder(f.path))}
          />
        )}
        {mobile && cur && (
          <div className="m-docs-new">
            <button type="button" className="m-btn" onClick={() => void doNewDoc()}>
              <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
              {t('docs.phone.newDoc')}
            </button>
            <button type="button" className="m-btn" onClick={() => setNewFolder(true)}>
              <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
              {t('docs.phone.newFolder')}
            </button>
          </div>
        )}
        {!mobile && (
          <>
            <header className="dc-head">
              <nav className="dc-crumbs" aria-label={t('docs.page.path')}>
                {crumbs.slice(0, -1).map((c) => (
                  <span key={c.path} className="dc-crumb-seg">
                    <button type="button" className="dc-crumb" onClick={() => goFolder(c.path)} {...dropProps(c.path)}>
                      {c.label}
                    </button>
                    <span aria-hidden="true">›</span>
                  </span>
                ))}
              </nav>
              <h1 className="dc-title">{title?.label ?? t('docs.page.title')}</h1>
              {cur && (
                <button type="button" className={`dc-title-star${favorites.includes(cur) ? ' is-on' : ''}`} aria-label={t('docs.page.favorite')} aria-pressed={favorites.includes(cur)} onClick={() => void setFav(cur, !favorites.includes(cur))}>
                  {favorites.includes(cur) ? '★' : '☆'}
                </button>
              )}
              <span className="dc-flex" />
              <div className="dc-seg" role="group" aria-label={t('docs.page.view')}>
                {(['list', 'grid'] as const).map((v) => (
                  <button key={v} type="button" aria-pressed={view === v} className={view === v ? 'is-on' : ''} onClick={() => setView(v)}>
                    {v === 'list' ? t('docs.page.viewList') : t('docs.page.viewGrid')}
                  </button>
                ))}
              </div>
              <button type="button" className="dc-btn" onClick={() => setNewFolder(true)}>
                {hasProjects ? <><Plus size={14} strokeWidth={1.8} aria-hidden="true" />{t('projects.docs.newFolder')}</> : t('docs.page.newFolder')}
              </button>
              <button type="button" className="dc-btn dc-btn-primary" onClick={() => void doNewDoc()}>
                {hasProjects ? <><Plus size={14} strokeWidth={1.8} aria-hidden="true" />{t('projects.make.doc')}</> : t('docs.page.newDoc')}
              </button>
            </header>
            <p className="dc-sub">
              {hasProjects && projects.length > 0 && cur === docsPlace?.path ? (
                t('docs.page.projectsHint')
              ) : (
                <>
                  {tildePath}
                  {listing && ` · ${t('docs.page.itemCount', { count: listing.entries.length })}`} · {t('docs.page.openHint')}
                </>
              )}
            </p>
          </>
        )}
        {checked.length > 0 && !mobile && (
          <div className="dc-selbar" role="region" aria-label={t('docs.page.selection')}>
            <b>{t('docs.page.selected', { count: checked.length })}</b>
            <span className="dc-selbar-hint">· {t('docs.page.dragHint')}</span>
            <span className="dc-flex" />
            <button type="button" onClick={() => setMoving(checked)}>
              {t('docs.menu.move')}
            </button>
            <button type="button" onClick={() => void Promise.all(checked.map((p) => window.nisso.docSetFavorite(p, true))).then((r) => r.length && setFavorites(r[r.length - 1].favorites)).catch(fail)}>
              {t('docs.page.favoriteSelected')}
            </button>
            <button type="button" className="is-danger" onClick={() => void doTrash(checked)}>
              {t('common.delete')}
            </button>
            <button type="button" className="dc-selbar-x" aria-label={t('docs.page.clearSelection')} onClick={() => setChecked([])}>
              ×
            </button>
          </div>
        )}
        {toast && (
          <div className={`dc-toast${toast.bad ? ' is-bad' : ''}`} role="status">
            {toast.bad ? '' : '✓ '}
            {toast.text}
            <span className="dc-flex" />
            {toast.undo && (
              <button type="button" className="dc-link" onClick={toast.undo}>
                {t('docs.page.undo')}
              </button>
            )}
          </div>
        )}
        <div className="dc-scroll">
          {hits ? (
            <div className="dc-list">
              <div className="dc-list-head">
                <span className="dc-col-name">{t('docs.page.results', { query: query.trim() })}</span>
              </div>
              {hits.length === 0 && <p className="dc-empty">{t('docs.page.noResults')}</p>}
              {hits.map((h) => (
                <div key={h.path} className="dc-row" onDoubleClick={() => openEntry({ path: h.path, name: h.name, isDir: false })} onClick={() => openEntry({ path: h.path, name: h.name, isDir: false })}>
                  <span className="dc-col-name">
                    <span className="dc-ico">¶</span>
                    <span className="dc-name">{h.name}</span>
                  </span>
                  <span className="dc-hit-path">{h.path.replace(place?.path ?? '', '').replace(/^\//, '')}</span>
                </div>
              ))}
            </div>
          ) : listing?.error ? (
            <p className="dc-empty">{errorText(listing.error)}</p>
          ) : places && !place ? (
            <p className="dc-empty">{t('common.unavailable')}</p>
          ) : (
            <DocsList
              view={mobile ? 'list' : view}
              entries={entries}
              loading={!listing}
              truncated={!!listing?.truncated}
              checked={checked}
              cursor={cursor}
              favorites={favorites}
              renaming={renaming}
              newFolder={newFolder}
              mobile={mobile}
              projectOf={hasProjects ? projectOf : undefined}
              names={names}
              menuOpen={menu?.entry.path ?? null}
              onKeyDown={onListKey}
              onCheck={toggleCheck}
              onClick={onRowClick}
              onOpen={(e) => openEntry(e)}
              onMenu={(e, x, y) => {
                setCursor(e.path)
                setMenu({ x, y, entry: e })
              }}
              onFavorite={(e) => void setFav(e.path, !favorites.includes(e.path))}
              onRename={doRename}
              onNewFolder={(n) => void doMkdir(n)}
              onDragStart={startDrag}
              onDragEnd={() => setDrag(null)}
              dropProps={dropProps}
              dragOver={drag?.over ?? null}
            />
          )}
        </div>
      </section>
      {menu && <PopMenu x={menu.x} y={menu.y} items={menuFor(menu.entry)} onClose={() => setMenu(null)} label={t('docs.list.more')} />}
      {mobile && moving && place && <MoveSheet paths={moving} place={place} onCancel={() => setMoving(null)} onMove={(dest) => void doMove(moving, dest)} />}
      {mobile && asking && (
        <TrashConfirm
          name={asking.name}
          onNo={() => setAsking(null)}
          onYes={() => {
            setAsking(null)
            void doTrash([asking.path])
          }}
        />
      )}
      {mobile && sharing && (
        <section className="m-sheet m-doc-sheet" role="dialog" aria-label={t('docs.share.label')}>
          <header className="m-sheet-head">
            <button type="button" className="m-back" aria-label={t('common.cancel')} onClick={() => setSharing(null)}>
              <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <span className="m-sheet-title">{baseName(sharing)}</span>
          </header>
          <div className="m-sheet-body">
            <SharePopover
              bots={bots}
              onCancel={() => setSharing(null)}
              onGo={async (bot, msg) => {
                const path = sharing
                setSharing(null)
                try {
                  await window.nisso.docShare(path, bot)
                  nav.openSession('', bot, `${msg.trim()}\n\n${t('docs.editor.documentLine', { path })}`.trim())
                } catch (e) {
                  fail(e)
                }
              }}
            />
          </div>
        </section>
      )}
      {!mobile && moving && place && (
        <MoveDialog
          paths={moving}
          place={place}
          current={cur ?? place.path}
          names={moving.map((p) => {
            const e = entries.find((x) => x.path === p)
            if (!e) return baseName(p)
            const d = displayName(e)
            return d.name + d.ext
          })}
          onCancel={() => setMoving(null)}
          onMove={(dest) => void doMove(moving, dest)}
          onMkdir={(parent, name) => doMkdir(name, parent)}
        />
      )}
    </div>
  )
}
