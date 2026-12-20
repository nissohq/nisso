// The folder's entries as a list (checkbox, icon, name, ★, "<bot> is editing…", last author · when, size, ⋯) or a grid.
import { FileText, Folder, Image } from 'lucide-react'
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type TouchEvent } from 'react'
import { isDocPath, USER_AUTHOR, type DocEntry } from '../../shared/docs'
import type { ProjectView } from '../../shared/projects'
import { ProjectMark } from '../projects/ProjectMark'
import { botColor } from '../ui/botColor'
import { authorLabel, cardTop, extOf, glyphOf, isImageName, stemOf, whenLabel } from './format'
import { AuthorDot } from './parts'
import { errorText } from '../ui/errorText'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'

interface Props {
  view: 'list' | 'grid'
  entries: DocEntry[]
  loading: boolean
  truncated: boolean
  checked: string[]
  cursor: string | null
  favorites: string[]
  renaming: string | null
  newFolder: boolean
  mobile: boolean
  /** Only to read and to open, as on a project's page: nothing to tick, to drag or to mark as a favorite. */
  plain?: boolean
  /** Where there are projects: line icons, and the mark of the project that a folder belongs to. */
  projectOf?: (path: string) => ProjectView | undefined
  names: (n: string) => string
  menuOpen: string | null
  onKeyDown(ev: KeyboardEvent): void
  onCheck(path: string): void
  onClick(e: DocEntry, ev: MouseEvent): void
  onOpen(e: DocEntry, ev: MouseEvent): void
  onMenu(e: DocEntry, x: number, y: number): void
  onFavorite(e: DocEntry): void
  onRename(path: string, name: string): void
  onNewFolder(name: string): void
  onDragStart(e: DocEntry, ev: DragEvent): void
  onDragEnd(): void
  dropProps(target: string): Record<string, unknown>
  dragOver: string | null
}

/** The name the list shows: a document's title (else the file stem) and its extension, muted. */
export function displayName(e: DocEntry): { name: string; ext: string } {
  if (e.isDir) return { name: e.name, ext: '' }
  const ext = extOf(e.name)
  return { name: isDocPath(e.name) && e.title ? e.title : stemOf(e.name), ext }
}

function InlineName({ initial, onDone, label }: { initial: string; onDone: (v: string | null) => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null)
  const [v, setV] = useState(initial)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])
  return (
    <input
      ref={ref}
      className="dc-rename"
      aria-label={label}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') onDone(v)
        if (e.key === 'Escape') onDone(null)
      }}
      onBlur={() => onDone(v)}
    />
  )
}

const iconOf = (e: Pick<DocEntry, 'name' | 'isDir'>) => {
  const Icon = e.isDir ? Folder : isImageName(e.name) ? Image : FileText
  return <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
}

/** How long a press on a row opens its menu on the phone (ms). */
export const LONG_PRESS_MS = 500

export function DocsList(p: Props) {
  const fixed = p.mobile || p.plain
  const sep = p.plain ? ', ' : ' · '
  const extShown = (name: string, ext: string): string => (p.plain && isDocPath(name) ? '' : ext)
  const ico = (e: Pick<DocEntry, 'name' | 'isDir'> & { path?: string }): ReactNode => {
    const project = e.isDir && e.path ? p.projectOf?.(e.path) : undefined
    if (project) return <ProjectMark project={project} size={18} />
    return p.plain || p.projectOf ? iconOf(e) : glyphOf(e.name, e.isDir)
  }
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const listRef = useRef<HTMLDivElement>(null)
  // The phone: a long press on a row opens its menu (and the tap that ends it does not open the row).
  const press = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false })
  const endPress = () => {
    if (press.current.timer) clearTimeout(press.current.timer)
    press.current.timer = null
  }
  useEffect(() => endPress, [])
  const longPress = (e: DocEntry) =>
    p.mobile
      ? {
          onTouchStart: (ev: TouchEvent) => {
            endPress()
            press.current.fired = false
            const tp = ev.touches[0]
            const x = tp?.clientX ?? 0
            const y = tp?.clientY ?? 0
            press.current.timer = setTimeout(() => {
              press.current.timer = null
              press.current.fired = true
              p.onMenu(e, x, y)
            }, LONG_PRESS_MS)
          },
          onTouchMove: endPress,
          onTouchEnd: endPress,
          onTouchCancel: endPress,
          onClickCapture: (ev: MouseEvent) => {
            if (!press.current.fired) return
            press.current.fired = false
            ev.preventDefault()
            ev.stopPropagation()
          }
        }
      : {}
  useEffect(() => {
    if (!p.cursor) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(p.cursor)}"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [p.cursor])

  const who = (e: DocEntry) => {
    const a = e.author ?? USER_AUTHOR
    return { a, label: authorLabel(a, p.names, t) }
  }
  const openMenu = (e: DocEntry, ev: MouseEvent) => {
    ev.preventDefault()
    ev.stopPropagation()
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect()
    if (ev.type === 'contextmenu') p.onMenu(e, ev.clientX, ev.clientY)
    else p.onMenu(e, r.right - 230, r.bottom + 6)
  }

  if (p.loading) return <p className="dc-empty">{t('common.loading')}</p>

  if (p.view === 'grid')
    return (
      <div className="dc-grid" ref={listRef} role="listbox" aria-label={t('docs.list.items')} aria-multiselectable tabIndex={0} onKeyDown={p.onKeyDown}>
        {p.entries.map((e) => {
          const { name, ext } = displayName(e)
          const { label } = who(e)
          const sel = p.checked.includes(e.path)
          return (
            <div
              key={e.path}
              role="option"
              aria-selected={sel}
              data-path={e.path}
              className={`dc-card${sel ? ' is-checked' : ''}${p.cursor === e.path ? ' is-cursor' : ''}${p.dragOver === e.path ? ' is-drop' : ''}`}
              draggable={!fixed}
              onDragStart={(ev) => p.onDragStart(e, ev)}
              onDragEnd={p.onDragEnd}
              {...(e.isDir ? p.dropProps(e.path) : {})}
              onClick={(ev) => {
                p.onClick(e, ev)
                if (!ev.metaKey && !ev.shiftKey && !fixed) p.onCheck(e.path)
              }}
              onDoubleClick={(ev) => p.onOpen(e, ev)}
              onContextMenu={(ev) => openMenu(e, ev)}
            >
              <div className={`dc-card-top${e.isDir ? ' is-folder' : ''}`} style={{ background: cardTop(e.cover, e.isDir, e.name) }}>
                <span className={`dc-card-ico${e.isDir ? ' is-folder' : ''}`}>{e.icon ?? ico(e)}</span>
                {p.favorites.includes(e.path) && <span className="dc-card-star">★</span>}
              </div>
              <div className="dc-card-body">
                <b className="dc-card-name">
                  {name}
                  <span className="dc-ext">{extShown(e.name, ext)}</span>
                </b>
                <span className="dc-card-meta">
                  {label}{sep}{whenLabel(e.mtime, t, lang)}
                </span>
              </div>
            </div>
          )
        })}
        {p.entries.length === 0 && <p className="dc-empty">{t('docs.list.empty')}</p>}
      </div>
    )

  return (
    <div className={p.plain ? 'dc-list is-plain' : 'dc-list'} ref={listRef} role="grid" aria-label={t('docs.list.items')} aria-multiselectable tabIndex={0} onKeyDown={p.onKeyDown}>
      <div className="dc-list-head" role="row">
        <span className="dc-col-check" />
        <span className="dc-col-name" role="columnheader">
          {t('docs.list.colName')}
        </span>
        <span className="dc-col-who" role="columnheader">
          {t('docs.list.colWho')}
        </span>
        <span className="dc-col-size" role="columnheader">
          {t('docs.list.colSize')}
        </span>
        <span className="dc-col-act" />
      </div>
      {p.newFolder && (
        <div className="dc-row" role="row">
          <span className="dc-col-check" />
          <span className="dc-col-name">
            <span className="dc-ico is-folder">{p.plain || p.projectOf ? iconOf({ name: '', isDir: true }) : '▰'}</span>
            <InlineName initial={t('docs.list.newFolderDefault')} label={t('docs.move.newFolderName')} onDone={(v) => p.onNewFolder(v ?? '')} />
          </span>
        </div>
      )}
      {p.entries.map((e) => {
        const { name, ext } = displayName(e)
        const { a, label } = who(e)
        const sel = p.checked.includes(e.path)
        const fav = p.favorites.includes(e.path)
        return (
          <div
            key={e.path}
            role="row"
            aria-selected={sel}
            data-path={e.path}
            className={`dc-row${sel ? ' is-checked' : ''}${p.cursor === e.path ? ' is-cursor' : ''}${p.dragOver === e.path ? ' is-drop' : ''}${e.hidden ? ' is-muted' : ''}`}
            title={e.error ? errorText(e.error) : undefined}
            draggable={!fixed && p.renaming !== e.path}
            onDragStart={(ev) => p.onDragStart(e, ev)}
            onDragEnd={p.onDragEnd}
            {...(e.isDir ? p.dropProps(e.path) : {})}
            onClick={(ev) => p.onClick(e, ev)}
            onDoubleClick={(ev) => p.onOpen(e, ev)}
            onContextMenu={(ev) => openMenu(e, ev)}
            {...longPress(e)}
          >
            <span className="dc-col-check">
              {!fixed && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={sel}
                  aria-label={t('docs.list.select', { name: e.name })}
                  className={`dc-check${sel ? ' is-on' : ''}`}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    p.onCheck(e.path)
                  }}
                >
                  {sel ? '✓' : ''}
                </button>
              )}
            </span>
            <span className="dc-col-name">
              <span className={`dc-ico${e.isDir ? ' is-folder' : ''}${e.icon ? ' is-emoji' : ''}`}>{e.icon ?? ico(e)}</span>
              {p.renaming === e.path ? (
                <InlineName initial={e.name} label={t('docs.list.newName')} onDone={(v) => p.onRename(e.path, v ?? e.name)} />
              ) : (
                <span className="dc-name">
                  {name}
                  <span className="dc-ext">{extShown(e.name, ext)}</span>
                </span>
              )}
              {fav && <span className="dc-star is-on">★</span>}
              {e.editing && (
                <span className="dc-editing" style={{ ['--bot' as string]: botColor(e.editing) }}>
                  <AuthorDot author={e.editing} label={p.names(e.editing)} size={14} />
                  {t('docs.list.editing', { name: p.names(e.editing) })}
                </span>
              )}
            </span>
            <span className="dc-col-who">
              <AuthorDot author={a} label={label} />
              <span className="dc-who-text">
                {label}{sep}{whenLabel(e.mtime, t, lang)}
              </span>
            </span>
            <span className="dc-col-size">{e.sizeLabel ?? ''}</span>
            <span className="dc-col-act">
              {!fixed && (
                <button
                  type="button"
                  className={`dc-row-btn dc-hover-only${fav ? ' is-fav' : ''}`}
                  aria-label={fav ? t('docs.list.unfavorite') : t('docs.list.favorite')}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    p.onFavorite(e)
                  }}
                >
                  {fav ? '★' : '☆'}
                </button>
              )}
              <button type="button" className={`dc-row-btn${p.menuOpen === e.path ? ' is-open' : ''}`} aria-label={t('docs.list.more')} aria-haspopup="menu" onClick={(ev) => openMenu(e, ev)}>
                ⋯
              </button>
            </span>
          </div>
        )
      })}
      {p.entries.length === 0 && !p.newFolder && <p className="dc-empty">{t('docs.list.empty')}</p>}
      {p.truncated && <p className="dc-empty">{t('docs.list.truncated')}</p>}
    </div>
  )
}
