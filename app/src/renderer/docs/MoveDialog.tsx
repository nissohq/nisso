// "Move N items": folder picker of the current place with search and "+ New folder here".
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Place } from '../../shared/files'
import type { DirEntry } from '../../shared/files'
import { useT } from '../i18n/I18nProvider'

interface Props {
  paths: string[]
  names: string[]
  place: Place
  /** The folder the items are in now (marked "current", not selectable). */
  current: string
  onCancel(): void
  onMove(dest: string): void
  onMkdir(parent: string, name: string): Promise<string | null>
}

const within = (p: string, root: string) => p === root || p.startsWith(root + '/')

export function MoveDialog({ paths, names, place, current, onCancel, onMove, onMkdir }: Props) {
  const { t } = useT()
  const [dirs, setDirs] = useState<Record<string, DirEntry[]>>({})
  const [open, setOpen] = useState<string[]>(() => {
    const rel = current === place.path ? [] : current.slice(place.path.length + 1).split('/')
    return [place.path, ...rel.map((_, i) => `${place.path}/${rel.slice(0, i + 1).join('/')}`)]
  })
  const [dest, setDest] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [mk, setMk] = useState(false)
  const [mkName, setMkName] = useState('')
  const box = useRef<HTMLDivElement>(null)

  const load = (p: string, force = false) => {
    if (dirs[p] && !force) return
    window.nisso
      .fsList(p, false)
      .then((r) => setDirs((d) => ({ ...d, [p]: (r.entries ?? []).filter((e) => e.isDir && !e.error) })))
      .catch(() => setDirs((d) => ({ ...d, [p]: [] })))
  }
  useEffect(() => {
    for (const p of open) load(p)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  useEffect(() => {
    box.current?.querySelector<HTMLInputElement>('input')?.focus()
  }, [])

  const rows = useMemo(() => {
    const out: { path: string; name: string; depth: number; open: boolean; leaf: boolean }[] = []
    const walk = (dir: string, depth: number) => {
      for (const e of dirs[dir] ?? []) {
        if (paths.some((p) => within(e.path, p))) continue // not into itself
        const o = open.includes(e.path)
        out.push({ path: e.path, name: e.name, depth, open: o, leaf: !!dirs[e.path] && dirs[e.path].length === 0 })
        if (o) walk(e.path, depth + 1)
      }
    }
    out.push({ path: place.path, name: place.label, depth: 0, open: open.includes(place.path), leaf: false })
    if (open.includes(place.path)) walk(place.path, 1)
    const f = q.trim().toLowerCase()
    return f ? out.filter((r) => r.name.toLowerCase().includes(f)) : out
  }, [dirs, open, place, paths, q])

  const destLabel = dest ? [place.label, ...(dest === place.path ? [] : dest.slice(place.path.length + 1).split('/'))].join(' › ') : '—'

  return (
    <div className="dc-modal" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        ref={box}
        className="dc-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('docs.move.title')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel()
          if (e.key === 'Enter' && dest && !mk) onMove(dest)
        }}
      >
        <div className="dc-dialog-head">
          <b>{t('docs.move.heading', { count: paths.length })}</b>
          <span>{names.join(', ')}</span>
        </div>
        <div className="dc-dialog-search">
          <input type="search" placeholder={t('docs.move.searchPlaceholder')} aria-label={t('docs.move.searchLabel')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="dc-picker" role="tree" aria-label={t('docs.move.target')}>
          {rows.map((r) => {
            const isCur = r.path === current
            return (
              <button
                key={r.path}
                type="button"
                role="treeitem"
                aria-selected={dest === r.path}
                aria-expanded={r.leaf ? undefined : r.open}
                className={`dc-picker-row${dest === r.path ? ' is-on' : ''}${isCur ? ' is-current' : ''}`}
                style={{ paddingLeft: 8 + r.depth * 16 }}
                onClick={() => !isCur && setDest(r.path)}
                onDoubleClick={() => setOpen((o) => (o.includes(r.path) ? o.filter((x) => x !== r.path) : [...o, r.path]))}
              >
                <span
                  className="dc-tree-arrow"
                  aria-hidden="true"
                  onClick={(e) => {
                    e.stopPropagation()
                    setOpen((o) => (o.includes(r.path) ? o.filter((x) => x !== r.path) : [...o, r.path]))
                  }}
                >
                  {r.leaf ? '' : r.open ? '▾' : '▸'}
                </span>
                <span className="dc-tree-ico">▰</span>
                {r.name}
                <span className="dc-picker-note">{isCur ? t('docs.move.current') : ''}</span>
              </button>
            )
          })}
        </div>
        <div className="dc-dialog-dest">
          {t('docs.move.to')} <span className="dc-dialog-dest-path">{destLabel}</span>
          {' · '}
          {mk ? (
            <input
              className="dc-rename"
              aria-label={t('docs.move.newFolderName')}
              autoFocus
              value={mkName}
              onChange={(e) => setMkName(e.target.value)}
              onKeyDown={async (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') setMk(false)
                if (e.key === 'Enter') {
                  const parent = dest ?? current
                  const made = await onMkdir(parent, mkName)
                  setMk(false)
                  setMkName('')
                  if (made) {
                    load(parent, true)
                    setOpen((o) => (o.includes(parent) ? o : [...o, parent]))
                    setDest(made)
                  }
                }
              }}
            />
          ) : (
            <button type="button" className="dc-link" onClick={() => setMk(true)}>
              {t('docs.move.newFolderHere')}
            </button>
          )}
        </div>
        <div className="dc-dialog-foot">
          <button type="button" className="dc-btn dc-btn-ghost" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="dc-btn dc-btn-primary" disabled={!dest} onClick={() => dest && onMove(dest)}>
            {t('docs.move.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
