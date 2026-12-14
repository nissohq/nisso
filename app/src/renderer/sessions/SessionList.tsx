import { ChevronRight, Folder, FolderMinus, FolderPlus, Pencil, Pin, PinOff, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type DragEvent, type UIEvent } from 'react'
import { getI18n } from 'react-i18next'
import type { SessionListItem, SessionsPage, SessionsQuery } from '../../shared/chat'
import { decodeError } from '../../shared/i18n/errors'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { folderStore, useFolders, type SessionFolder } from './folders'
import { NEW_TAB_ICON, RowContextMenu, type RowMenuItem } from './RowContextMenu'
import { SourceIcon } from './SourceIcon'
import { unreadStore, useUnread } from './unread'
import { errorText } from '../ui/errorText'

const PAGE = 50
const DEBOUNCE_MS = 300
const REFRESH_MS = 60_000
/** While the engine is still starting (its session store is not up yet), the list checks again this often. */
const STARTING_REFRESH_MS = 5_000

/** The first page with what the read found; a bridge without `sessionsPage` (older phone build) reads plain `sessions`. */
export function loadPage(query: SessionsQuery): Promise<SessionsPage> {
  const api = window.nisso
  if (typeof api.sessionsPage === 'function') return Promise.resolve(api.sessionsPage(query))
  return Promise.resolve(api.sessions(query)).then((sessions) => ({ sessions, state: 'ready' as const }))
}

// The everyday chat surfaces need no label. (We never send source:'desktop': it enables the desktop_ui toolset.)
const HIDDEN_SOURCES = new Set(['desktop', 'local'])

/** The source worth an icon on a row (Telegram, CLI…), or null for the everyday surfaces. */
export function visibleSource(s: { source: string | null }): string | null {
  return s.source && !HIDDEN_SOURCES.has(s.source) ? s.source : null
}

const GROUPS = ['today', 'yesterday', 'week', 'older'] as const

const GROUP_LABEL_KEYS = {
  today: 'sessions.group.today',
  yesterday: 'sessions.group.yesterday',
  week: 'sessions.group.week',
  older: 'sessions.group.older'
} as const satisfies Record<(typeof GROUPS)[number], string>

// Plain helpers (also used by the sidebars) translate with the live instance.
const i18n = () => getI18n()

/** Date bucket of a unix-seconds timestamp relative to `nowMs` (calendar days in local time). */
export function dateGroup(ts: number | null | undefined, nowMs: number): (typeof GROUPS)[number] {
  if (ts == null) return 'older'
  const d = new Date(nowMs)
  const [y, m, day] = [d.getFullYear(), d.getMonth(), d.getDate()]
  const today = new Date(y, m, day).getTime()
  const yesterday = new Date(y, m, day - 1).getTime()
  const weekAgo = new Date(y, m, day - 7).getTime()
  const at = ts * 1000
  if (at >= today) return 'today'
  if (at >= yesterday) return 'yesterday'
  if (at >= weekAgo) return 'week'
  return 'older'
}

/** Groups rows (keeping their order) under non-empty date headers. */
export function groupByDate(rows: SessionListItem[], nowMs: number = Date.now()) {
  const buckets = new Map<string, SessionListItem[]>(GROUPS.map((g) => [g, []]))
  for (const r of rows) buckets.get(dateGroup(r.lastActive, nowMs))!.push(r)
  return GROUPS.map((g) => ({ label: i18n().t(GROUP_LABEL_KEYS[g]), rows: buckets.get(g)! })).filter((g) => g.rows.length > 0)
}

/** Short last-activity label for a row: time today, "yesterday", weekday within a week, else month and day. */
export function rowTime(ts: number | null | undefined, nowMs: number = Date.now()): string {
  if (ts == null) return ''
  const g = dateGroup(ts, nowMs)
  const d = new Date(ts * 1000)
  const lang = (i18n().language || 'en') as Lang
  if (g === 'today') return formatTime(d, lang)
  if (g === 'yesterday') return i18n().t('sessions.yesterday')
  if (g === 'week') return formatDate(d, lang, 'weekday')
  return formatDate(d, lang, 'shortMonth')
}

export function sessionTitle(s: Pick<SessionListItem, 'title' | 'preview'>): string {
  return s.title?.trim() || s.preview?.trim().slice(0, 60) || i18n().t('sessions.untitled')
}

/** Second line of a detailed row: the preview, unless the title is already made from it. */
export function previewLine(s: Pick<SessionListItem, 'title' | 'preview'>): string {
  if (!s.title?.trim()) return ''
  return s.preview?.trim().replace(/\s+/g, ' ') ?? ''
}

interface Props {
  selectedId: string | null
  onSelect: (id: string, profile: string, row: SessionListItem) => void
  onNew?: () => void
  /** Bot profile to list (default: the main agent). */
  profile?: string
  /** List kanban/cron/subagent runs instead of conversations. */
  automatic?: boolean
  /** Hide the new-conversation button. */
  hideNew?: boolean
  /** Bump to refetch (e.g. after a new session was created). */
  reloadToken?: number
  /** Called with the first page of the unfiltered list each time it is (re)loaded from scratch. */
  onLoaded?: (rows: SessionListItem[]) => void
  /** Pinned conversations on top and local folders (the main sidebar). */
  organize?: boolean
  /** A conversation got a new title here (open tabs follow it). */
  onRenamed?: (row: SessionListItem, title: string) => void
  /** A conversation was deleted here (its open tabs close). */
  onDeleted?: (row: SessionListItem) => void
  /** Two-line rows with last-activity time and preview (the phone list). */
  detailed?: boolean
  /** The bot page look (BotDetail mockup): search with a "+" in one row, two-line rows with a mark. */
  variant?: 'bot'
  /** Search field text (default "Search sessions…"). */
  searchPlaceholder?: string
  /** `variant="bot"`: a ✓/✗ before the row (runs). */
  rowMark?: (s: SessionListItem) => { glyph: string; tone: 'ok' | 'bad' | 'live'; label: string } | null
  /** `variant="bot"`: the second line (default: the preview). */
  rowPreview?: (s: SessionListItem) => string
}

const DND_SESSION = 'application/x-nisso-session'

/** A bot-page row (BotDetail mockup): optional ✓/✗, the title with its time, a preview line. */
function BotRowBody({ s, mark, preview, pinned }: { s: SessionListItem; mark: { glyph: string; tone: string; label: string } | null; preview: string; pinned: boolean }) {
  const { t } = useT()
  return (
    <>
      {mark && (
        <span className={`sess-mark sess-mark-${mark.tone}`} role="img" aria-label={mark.label}>
          {mark.glyph}
        </span>
      )}
      <span className="sess-bot-main">
        <span className="sess-bot-top">
          {pinned && <Pin className="sess-pin" size={11} strokeWidth={1.8} aria-label={t('sessions.pinned')} />}
          <span className="sess-title">{sessionTitle(s)}</span>
          <span className="sess-time">{rowTime(s.lastActive)}</span>
        </span>
        {preview && <span className="sess-preview">{preview}</span>}
      </span>
    </>
  )
}

export function SessionList({
  selectedId,
  onSelect,
  onNew,
  profile,
  automatic,
  hideNew,
  reloadToken = 0,
  onLoaded,
  organize,
  onRenamed,
  onDeleted,
  detailed,
  variant,
  searchPlaceholder,
  rowMark,
  rowPreview
}: Props) {
  const { t } = useT()
  const bot = variant === 'bot'
  const placeholder = searchPlaceholder ?? t('sessions.search')
  const paneHost = useOptionalPaneHost()
  const folders = useFolders()
  const [menu, setMenu] = useState<
    { x: number; y: number; row: SessionListItem; folder?: undefined } | { x: number; y: number; folder: SessionFolder; row?: undefined } | null
  >(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [editingFolder, setEditingFolder] = useState<string | null>(null)
  const [dropOn, setDropOn] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const editable = !automatic
  const closeMenu = useCallback(() => setMenu(null), [])
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<SessionListItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState<string | false>(false)
  /** The last first-page read: 'starting' (engine still starting) or 'busy' (try again) show a note instead of "empty". */
  const [storeState, setStoreState] = useState<SessionsPage['state']>('ready')
  const storeStateRef = useRef(storeState)
  storeStateRef.current = storeState
  const [more, setMore] = useState(false)
  const busy = useRef(false)
  const gen = useRef(0)
  const qRef = useRef(q)
  qRef.current = q
  const onLoadedRef = useRef(onLoaded)
  onLoadedRef.current = onLoaded
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const unread = useUnread()
  // Automatic runs (cron, kanban…) are not replies to the user: they never light the unread dot.
  useEffect(() => {
    if (!automatic) unreadStore().noteRows(rows)
    if (organize) folderStore.noteTitles(rows.map((r) => ({ id: r.id, title: sessionTitle(r) })))
  }, [rows, automatic, organize])
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(null), 6000)
    return () => clearTimeout(timer)
  }, [error])

  useEffect(() => {
    const timer = setTimeout(() => setQ(input.trim()), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input])

  const query = (offset: number) => ({
    ...(profile ? { profile } : {}),
    ...(automatic ? { automatic } : {}),
    ...(qRef.current ? { q: qRef.current } : {}),
    offset
  })

  /** Refetch the first page, keeping any further pages already loaded. */
  const reload = useCallback(() => {
    const g = gen.current
    void loadPage(query(0))
      .then(({ sessions: fresh, state }) => {
        if (g !== gen.current) return
        const wasWaiting = storeStateRef.current !== 'ready'
        setStoreState(state)
        setLoaded(true)
        setFailed(false)
        if (state !== 'ready') return
        setRows((prev) => {
          const ids = new Set(fresh.map((r) => r.id))
          return [...fresh, ...prev.slice(PAGE).filter((r) => !ids.has(r.id))]
        })
        // The engine came up: this is the list's first real load.
        if (wasWaiting) {
          setMore(fresh.length >= PAGE)
          if (!qRef.current) onLoadedRef.current?.(fresh)
        }
      })
      .catch((e) => g === gen.current && (setFailed(failText(e)), setLoaded(true)))
  }, [])

  // New query: start over.
  useEffect(() => {
    const g = ++gen.current
    busy.current = false
    setLoaded(false)
    void loadPage(query(0))
      .then(({ sessions: r, state }) => {
        if (g !== gen.current) return
        setStoreState(state)
        setRows(r)
        setMore(r.length >= PAGE)
        setFailed(false)
        setLoaded(true)
        if (!qRef.current && state === 'ready') onLoadedRef.current?.(r)
      })
      .catch((e) => {
        if (g !== gen.current) return
        setRows([])
        setFailed(failText(e))
        setLoaded(true)
      })
  }, [q])

  // Refetch on demand, every 60 s, and when the selected session gets a (new) title.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    reload()
  }, [reloadToken, reload])
  useEffect(() => {
    const timer = setInterval(reload, storeState === 'starting' ? STARTING_REFRESH_MS : REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload, storeState])
  useEffect(() => {
    if (!selectedId) return
    return window.nisso.onChatEvent((e) => {
      if (e.storedId === selectedId && e.type === 'session.title') reload()
    })
  }, [selectedId, reload])

  const loadMore = useCallback(() => {
    if (busy.current || !more) return
    busy.current = true
    const g = gen.current
    void window.nisso
      .sessions(query(rowsRef.current.length))
      .then((r) => {
        if (g !== gen.current) return
        setRows((prev) => {
          const ids = new Set(prev.map((x) => x.id))
          return [...prev, ...r.filter((x) => !ids.has(x.id))]
        })
        setMore(r.length >= PAGE)
      })
      .catch(() => {})
      .finally(() => {
        if (g === gen.current) busy.current = false
      })
  }, [more])

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) loadMore()
  }

  const patchRow = (id: string, patch: Partial<SessionListItem>) => setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  /** A coded error (e.g. a damaged session store) says what to do; anything else is just "unavailable". */
  function failText(e: unknown): string {
    return decodeError(e) ? errorText(e) : t('common.unavailable')
  }
  const fail = (e: unknown) => setError(errorText(e) || t('sessions.failed'))

  const rename = (row: SessionListItem, raw: string) => {
    setRenaming(null)
    const title = raw.trim()
    if (!title || title === sessionTitle(row)) return
    const before = row.title
    patchRow(row.id, { title })
    folderStore.noteTitles([{ id: row.id, title }])
    onRenamed?.(row, title)
    void window.nisso.sessionUpdate(row.id, row.profile || 'default', { title }).then(reload, (e) => {
      patchRow(row.id, { title: before })
      fail(e)
    })
  }
  const setPinned = (row: SessionListItem, pinned: boolean) => {
    patchRow(row.id, { pinned })
    if (pinned && !rowsRef.current.some((r) => r.id === row.id)) setRows((prev) => [{ ...row, pinned }, ...prev])
    void window.nisso.sessionUpdate(row.id, row.profile || 'default', { pinned }).then(reload, (e) => {
      patchRow(row.id, { pinned: !pinned })
      fail(e)
    })
  }
  const remove = (row: SessionListItem) => {
    const before = rowsRef.current
    setRows((prev) => prev.filter((r) => r.id !== row.id))
    void window.nisso.sessionDelete(row.id, row.profile || 'default').then(
      () => {
        folderStore.forget(row.id)
        onDeleted?.(row)
      },
      (e) => {
        setRows(before)
        fail(e)
      }
    )
  }
  const fileInto = (row: SessionListItem, folder: string | null) =>
    folderStore.move(row.id, folder, { title: sessionTitle(row), profile: row.profile || 'default' })
  const newFolder = (row?: SessionListItem) => {
    const id = folderStore.create(t('sessions.newFolder'))
    if (row) fileInto(row, id)
    setEditingFolder(id)
  }

  const rowMenu = (row: SessionListItem): RowMenuItem[] => {
    const items: RowMenuItem[] = []
    if (paneHost)
      items.push({
        label: t('sessions.openInTab'),
        icon: NEW_TAB_ICON,
        onSelect: () => paneHost.open({ kind: 'chat', title: sessionTitle(row), sessionId: row.id, profile: row.profile || 'default' })
      })
    if (!editable) return items
    items.push(
      row.pinned
        ? { label: t('sessions.unpin'), icon: PinOff, onSelect: () => setPinned(row, false), separator: items.length > 0 }
        : { label: t('sessions.pin'), icon: Pin, onSelect: () => setPinned(row, true), separator: items.length > 0 },
      { label: t('sessions.rename'), icon: Pencil, onSelect: () => setRenaming(row.id) }
    )
    if (organize) {
      const current = folders.members[row.id]?.folder
      folders.folders.forEach((f, i) =>
        items.push({ label: f.name, icon: Folder, checked: f.id === current, section: i === 0 ? t('sessions.intoFolder') : undefined, onSelect: () => fileInto(row, f.id) })
      )
      items.push({ label: t('sessions.newFolderEllipsis'), icon: FolderPlus, onSelect: () => newFolder(row), separator: folders.folders.length === 0 })
      if (current) items.push({ label: t('sessions.removeFromFolder'), icon: FolderMinus, onSelect: () => fileInto(row, null) })
    }
    items.push({ label: t('common.delete'), icon: Trash2, confirm: t('sessions.confirmDelete'), separator: true, onSelect: () => remove(row) })
    return items
  }
  const folderMenu = (f: SessionFolder): RowMenuItem[] => [
    { label: t('sessions.renameFolder'), icon: Pencil, onSelect: () => setEditingFolder(f.id) },
    { label: t('sessions.deleteFolder'), icon: Trash2, confirm: t('sessions.confirmDeleteFolder'), onSelect: () => folderStore.remove(f.id) }
  ]

  // ---- drag a conversation onto a folder (or back onto the date list) ----
  const dropZone = (key: string, folder: string | null) =>
    organize
      ? {
          onDragOver: (e: DragEvent) => {
            if (!e.dataTransfer.types.includes(DND_SESSION)) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            if (dropOn !== key) setDropOn(key)
          },
          onDragLeave: (e: DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropOn((k) => (k === key ? null : k))
          },
          onDrop: (e: DragEvent) => {
            setDropOn(null)
            const id = e.dataTransfer.getData(DND_SESSION)
            if (!id) return
            e.preventDefault()
            const row = byId.get(id)
            if (row) fileInto(row, folder)
            else folderStore.move(id, folder)
          }
        }
      : {}

  const byId = new Map(rows.map((r) => [r.id, r]))
  const organizing = organize && !q
  const pinned = organizing ? rows.filter((r) => r.pinned) : []
  const pinnedIds = new Set(pinned.map((r) => r.id))
  const inFolder = (id: string) => organizing && !!folders.members[id] && !pinnedIds.has(id)
  const loose = organizing ? rows.filter((r) => !pinnedIds.has(r.id) && !inFolder(r.id)) : rows
  const folderRows = (f: SessionFolder): SessionListItem[] =>
    Object.entries(folders.members)
      .filter(([id, m]) => m.folder === f.id && !pinnedIds.has(id))
      .map(([id, m]) => byId.get(id) ?? { id, title: m.title || null, preview: null, lastActive: null, source: null, profile: m.profile })
      .sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))

  const renderRow = (s: SessionListItem) => {
    const src = visibleSource(s)
    const withMenu = !!paneHost || editable
    return (
      <li
        key={s.id}
        className={paneHost ? 'sess-row-wrap' : undefined}
        onContextMenu={
          withMenu
            ? (e) => {
                e.preventDefault()
                setMenu({ x: e.clientX, y: e.clientY, row: s })
              }
            : undefined
        }
      >
        {renaming === s.id ? (
          <input
            className="sess-rename"
            aria-label={t('sessions.newTitle')}
            defaultValue={sessionTitle(s)}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') rename(s, e.currentTarget.value)
              if (e.key === 'Escape') setRenaming(null)
            }}
            onBlur={(e) => rename(s, e.currentTarget.value)}
          />
        ) : (
          <button
            type="button"
            className={bot ? 'sess-row sess-row-bot' : detailed ? 'sess-row sess-row-detailed' : 'sess-row sess-row-inline'}
            aria-current={s.id === selectedId ? 'true' : undefined}
            draggable={!!organizing}
            onDragStart={(e) => {
              e.dataTransfer.setData(DND_SESSION, s.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onClick={() => onSelect(s.id, s.profile || 'default', s)}
          >
            {bot ? (
              <BotRowBody s={s} mark={rowMark?.(s) ?? null} preview={rowPreview ? rowPreview(s) : previewLine(s) || s.preview?.trim() || ''} pinned={!!s.pinned && !!organizing} />
            ) : detailed ? (
              <span className="sess-detail">
                <span className="sess-detail-top">
                  {s.pinned && <Pin className="sess-pin" size={12} strokeWidth={1.8} aria-label={t('sessions.pinned')} />}
                  <span className="sess-title">{sessionTitle(s)}</span>
                  <span className="sess-time">{rowTime(s.lastActive)}</span>
                </span>
                <span className="sess-detail-bottom">
                  {src && <SourceIcon source={src} />}
                  <span className="sess-preview">{previewLine(s)}</span>
                  {unread.ids.has(s.id) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
                </span>
              </span>
            ) : (
              <>
                {s.pinned && organizing && <Pin className="sess-pin" size={11} strokeWidth={1.8} aria-label={t('sessions.pinned')} />}
                <span className="sess-title">{sessionTitle(s)}</span>
                {src && <SourceIcon source={src} />}
                {unread.ids.has(s.id) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
              </>
            )}
          </button>
        )}
        {paneHost && renaming !== s.id && (
          <button
            type="button"
            className="sess-row-pane"
            aria-label={t('sessions.openInTab')}
            title={t('sessions.openInTab')}
            onClick={(e) => {
              e.stopPropagation()
              paneHost.open({ kind: 'chat', title: sessionTitle(s), sessionId: s.id, profile: s.profile || 'default' })
            }}
          >
            <NEW_TAB_ICON size={13} strokeWidth={1.6} aria-hidden />
          </button>
        )}
      </li>
    )
  }

  const renderFolder = (f: SessionFolder) => {
    const list = folderRows(f)
    const key = `folder:${f.id}`
    return (
      <section key={f.id} className={`sess-group sess-folder${dropOn === key ? ' sess-drop' : ''}`} aria-label={t('sessions.folderLabel', { name: f.name })} {...dropZone(key, f.id)}>
        {editingFolder === f.id ? (
          <input
            className="sess-rename sess-folder-rename"
            aria-label={t('sessions.folderName')}
            defaultValue={f.name}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                folderStore.rename(f.id, e.currentTarget.value)
                setEditingFolder(null)
              }
              if (e.key === 'Escape') setEditingFolder(null)
            }}
            onBlur={(e) => {
              folderStore.rename(f.id, e.currentTarget.value)
              setEditingFolder(null)
            }}
          />
        ) : (
          <button
            type="button"
            className="sess-folder-head"
            aria-expanded={!f.collapsed}
            onClick={() => folderStore.toggle(f.id)}
            onDoubleClick={() => setEditingFolder(f.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, folder: f })
            }}
          >
            <ChevronRight className="sess-folder-chev" size={13} strokeWidth={1.8} aria-hidden />
            <Folder size={13} strokeWidth={1.6} aria-hidden />
            <span className="sess-title">{f.name}</span>
            <span className="sess-folder-count">{list.length}</span>
          </button>
        )}
        {!f.collapsed && list.length > 0 && <ul className="sess-rows sess-folder-rows">{list.map(renderRow)}</ul>}
      </section>
    )
  }

  const empty = rows.length === 0 && !(organizing && folders.folders.length > 0)

  return (
    <aside className={bot ? 'sess-list sess-list-bot' : detailed ? 'sess-list sess-list-detailed' : 'sess-list'} aria-label={t('sessions.listLabel')}>
      {bot ? (
        <div className="sess-head sess-head-bot">
          <input className="sess-search" type="search" value={input} placeholder={placeholder} aria-label={placeholder} onChange={(e) => setInput(e.target.value)} />
          {!hideNew && (
            <button type="button" className="sess-plus" aria-label={t('sessions.new')} title={t('sessions.new')} onClick={onNew}>
              <Plus size={15} strokeWidth={1.8} aria-hidden />
            </button>
          )}
        </div>
      ) : (
      <div className="sess-head">
        {!hideNew && (
          <div className="sess-head-row">
            <button type="button" className="btn sess-new" onClick={onNew}>
              <Plus size={14} strokeWidth={1.6} aria-hidden />
              {t('sessions.new')}
            </button>
            {organize && (
              <button type="button" className="btn sess-new-folder" aria-label={t('sessions.newFolder')} title={t('sessions.newFolder')} onClick={() => newFolder()}>
                <FolderPlus size={14} strokeWidth={1.6} aria-hidden />
              </button>
            )}
          </div>
        )}
        <input
          className="sess-search"
          type="search"
          value={input}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(e) => setInput(e.target.value)}
        />
      </div>
      )}
      {error && (
        <p className="muted-line sess-note sess-error" role="alert">
          {error}
        </p>
      )}
      <div className="sess-scroll" data-testid="session-scroll" onScroll={onScroll}>
        {failed && rows.length === 0 ? (
          <p className="muted-line sess-note">{failed}</p>
        ) : storeState === 'starting' && rows.length === 0 ? (
          <p className="muted-line sess-note" role="status">{t('sessions.starting')}</p>
        ) : storeState === 'busy' && rows.length === 0 ? (
          <p className="muted-line sess-note" role="status">
            {t('sessions.busy')}{' '}
            <button type="button" className="sess-retry" onClick={reload}>
              {t('sessions.retry')}
            </button>
          </p>
        ) : loaded && empty ? (
          <p className="muted-line sess-note">{q ? t('sessions.noResults') : automatic ? t('sessions.noRuns') : t('sessions.empty')}</p>
        ) : (
          <div className="sess-groups">
            {pinned.length > 0 && (
              <section className="sess-group sess-pinned" aria-label={t('sessions.pinnedGroup')}>
                <h3 className="sess-group-head">{t('sessions.pinnedGroup')}</h3>
                <ul className="sess-rows">{pinned.map(renderRow)}</ul>
              </section>
            )}
            {organizing && folders.folders.length > 0 && (
              <div className="sess-folders" aria-label={t('sessions.folders')}>
                <h3 className="sess-group-head">{t('sessions.folders')}</h3>
                {folders.folders.map(renderFolder)}
              </div>
            )}
            <div className={dropOn === 'loose' ? 'sess-loose sess-drop' : 'sess-loose'} {...dropZone('loose', null)}>
              {groupByDate(loose).map((g) => (
                <section key={g.label} className="sess-group" aria-label={g.label}>
                  <h3 className="sess-group-head">{g.label}</h3>
                  <ul className="sess-rows">{g.rows.map(renderRow)}</ul>
                </section>
              ))}
            </div>
          </div>
        )}
      </div>
      {menu && (
        <RowContextMenu
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          items={menu.row ? rowMenu(menu.row) : folderMenu(menu.folder)}
        />
      )}
    </aside>
  )
}
