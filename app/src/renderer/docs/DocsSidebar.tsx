// The Documents inner panel: search, Favorites, Places, the folder tree (a drop target), Show hidden files.
import { DOCS_PLACE_LABEL } from '../../shared/docs'
import { Folder } from 'lucide-react'
import { useEffect, useRef, type DragEvent, type KeyboardEvent } from 'react'
import type { Place } from '../../shared/files'
import type { ProjectView } from '../../shared/projects'
import { ProjectMark } from '../projects/ProjectMark'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'

export interface TreeRow {
  path: string
  name: string
  depth: number
  open: boolean
  /** Known to have no subfolders. */
  leaf: boolean
  error?: string
}

interface FavRow {
  path: string
  isDoc: boolean
  title: string
  icon: string
}

const PLACE_ICONS: Record<string, string> = { [DOCS_PLACE_LABEL]: '◫', DEV: '›_' }

interface Props {
  places: Place[]
  place: Place | null
  favorites: FavRow[]
  favSet: string[]
  /** Left out: there are none to show, and everything is drawn as without them. */
  projects?: { list: ProjectView[]; of(path: string): ProjectView | undefined; onOpen(p: ProjectView): void }
  rows: TreeRow[]
  current: string | null
  query: string
  onQuery(q: string): void
  onPlace(p: Place): void
  onFolder(path: string): void
  onToggle(path: string, want?: boolean): void
  onFavorite(f: FavRow): void
  showHidden: boolean
  onShowHidden(v: boolean): void
  drag: { paths: string[]; over: string | null } | null
  dropProps(target: string): Record<string, unknown>
}

export function DocsSidebar(p: Props) {
  const { t } = useT()
  const placeIcon = (label: string) =>
    label === t('files.places.downloads') ? '↓' : label === t('files.places.home') ? '⌂' : PLACE_ICONS[label] ?? '▰'
  const search = useRef<HTMLInputElement>(null)
  // ⌘P focuses the search.
  useEffect(() => {
    const on = (ev: globalThis.KeyboardEvent) => {
      if (ev.metaKey && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'p') {
        ev.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])

  const onTreeKey = (ev: KeyboardEvent) => {
    const i = p.rows.findIndex((r) => r.path === p.current)
    const r = p.rows[i]
    const focus = (j: number) => {
      const target = p.rows[Math.max(0, Math.min(p.rows.length - 1, j))]
      if (!target) return
      p.onFolder(target.path)
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`.dc-tree [data-path="${CSS.escape(target.path)}"]`)?.focus())
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      focus(i + 1)
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      focus(i - 1)
    } else if (ev.key === 'ArrowRight' && r) {
      ev.preventDefault()
      if (!r.open) p.onToggle(r.path, true)
      else focus(i + 1)
    } else if (ev.key === 'ArrowLeft' && r) {
      ev.preventDefault()
      if (r.open && r.depth > 0) p.onToggle(r.path, false)
      else {
        const parent = p.rows.slice(0, i).reverse().find((x) => x.depth < r.depth)
        if (parent) focus(p.rows.indexOf(parent))
      }
    } else if (ev.key === 'Home') {
      ev.preventDefault()
      focus(0)
    } else if (ev.key === 'End') {
      ev.preventDefault()
      focus(p.rows.length - 1)
    }
  }

  const n = p.drag?.paths.length ?? 0

  return (
    <aside className="dc-side" aria-label={t('docs.sidebar.label')}>
      <div className="dc-search">
        <span className="dc-search-ico" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        </span>
        <input ref={search} type="search" placeholder={t('docs.sidebar.searchPlaceholder')} aria-label={t('docs.sidebar.searchLabel')} value={p.query} onChange={(e) => p.onQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && p.onQuery('')} />
        <span className="dc-search-key" aria-hidden="true">
          ⌘P
        </span>
      </div>
      <div className="dc-side-scroll">
        {!!p.projects?.list.length && (
          <>
            <h2 className="dc-side-title">{t('projects.title')}</h2>
            {p.projects.list.map((x) => (
              <button key={x.id} type="button" className="dc-side-row" aria-current={!!p.current && p.projects?.of(p.current)?.id === x.id ? 'true' : undefined} onClick={() => p.projects?.onOpen(x)}>
                <ProjectMark project={x} size={17} />
                <span className="dc-side-label">{x.name}</span>
              </button>
            ))}
          </>
        )}
        {p.favorites.length > 0 && (
          <>
            <h2 className="dc-side-title">{t('docs.sidebar.favorites')}</h2>
            {p.favorites.map((f) => (
              <button key={f.path} type="button" className="dc-side-row" title={f.path} onClick={() => p.onFavorite(f)} {...(f.isDoc ? {} : p.dropProps(f.path))}>
                <span className={f.isDoc ? 'dc-side-ico' : 'dc-side-ico is-folder'}>{f.icon}</span>
                <span className="dc-side-label">{f.title}</span>
                <span className="dc-star is-on">★</span>
              </button>
            ))}
          </>
        )}
        <h2 className="dc-side-title">{t('docs.sidebar.places')}</h2>
        {p.places.map((pl) => (
          <button key={pl.path} type="button" className="dc-side-row" aria-current={pl.path === p.place?.path ? 'true' : undefined} title={pl.path} onClick={() => p.onPlace(pl)} {...p.dropProps(pl.path)}>
            {p.projects ? <Folder className="dc-side-line" size={16} strokeWidth={1.8} aria-hidden="true" /> : <span className="dc-side-ico is-muted">{placeIcon(pl.label)}</span>}
            <span className="dc-side-label">{pl.label}</span>
          </button>
        ))}
        <h2 className="dc-side-title">{t('docs.sidebar.folders')}</h2>
        <div className="dc-tree" role="tree" aria-label={t('docs.sidebar.folders')} onKeyDown={onTreeKey}>
          {p.rows.map((r) => {
            const cur = r.path === p.current
            const project = p.projects?.of(r.path)
            const over = p.drag?.over === r.path
            return (
              <div
                key={r.path}
                role="treeitem"
                aria-level={r.depth + 1}
                aria-expanded={r.leaf ? undefined : r.open}
                aria-selected={cur}
                data-path={r.path}
                tabIndex={cur || (!p.current && r.depth === 0) ? 0 : -1}
                className={`dc-tree-row${cur ? ' is-current' : ''}${over ? ' is-drop' : ''}`}
                style={{ paddingLeft: 8 + r.depth * 14 }}
                title={r.error ? errorText(r.error) : r.path}
                onClick={() => p.onFolder(r.path)}
                {...(p.dropProps(r.path) as { onDragOver?: (e: DragEvent) => void })}
              >
                <span
                  className="dc-tree-arrow"
                  aria-hidden="true"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (!r.leaf) p.onToggle(r.path)
                  }}
                >
                  {r.leaf ? '' : r.open ? '▾' : '▸'}
                </span>
                {project ? <ProjectMark project={project} size={14} /> : p.projects ? <Folder className="dc-side-line" size={14} strokeWidth={1.8} aria-hidden="true" /> : <span className="dc-tree-ico">▰</span>}
                <span className="dc-tree-name">{r.name}</span>
                {p.favSet.includes(r.path) && <span className="dc-star is-on">★</span>}
                {over && (
                  <span className="dc-drop-chip" aria-hidden="true">
                    ▤ {t('docs.sidebar.dropChip', { count: n, name: r.name })}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <label className="dc-side-foot">
        {t('docs.sidebar.showHidden')}
        <span className="dc-flex" />
        <button type="button" role="switch" aria-checked={p.showHidden} aria-label={t('docs.sidebar.showHidden')} className={`dc-switch${p.showHidden ? ' is-on' : ''}`} onClick={() => p.onShowHidden(!p.showHidden)}>
          <span />
        </button>
      </label>
    </aside>
  )
}
