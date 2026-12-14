import { Fragment, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { MIN_COLUMN_PX, usePane, usePaneStore, type PaneTab } from '../pane/store'
import { useT } from '../i18n/I18nProvider'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import { TabStrip } from './TabStrip'

/**
 * Split view: side-by-side columns, each with its own tab strip and the content of its shown tab, separated by
 * draggable dividers. Clicking into a column focuses it; too narrow a window folds columns into their neighbour.
 */
export function PaneColumns({ renderTab }: { renderTab: (tab: PaneTab) => ReactNode }) {
  const { t } = useT()
  const store = usePaneStore()
  const pane = usePane()
  const root = useRef<HTMLDivElement>(null)
  const colRefs = useRef(new Map<string, HTMLElement>())

  useEffect(() => {
    const el = root.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const w = el.getBoundingClientRect().width
      if (w > 0) store.fit(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [store])

  const measured = () => pane.columns.map((c) => colRefs.current.get(c.id)?.getBoundingClientRect().width ?? MIN_COLUMN_PX)
  /** Moves the border between column i and i+1 by dx px, keeping both at least MIN_COLUMN_PX. */
  const shift = (start: number[], i: number, dx: number) => {
    const pair = start[i] + start[i + 1]
    const left = Math.min(Math.max(start[i] + dx, MIN_COLUMN_PX), pair - MIN_COLUMN_PX)
    const next = [...start]
    next[i] = left
    next[i + 1] = pair - left
    store.setWidths(next)
  }
  const startDrag = (i: number) => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const start = measured()
    const x0 = e.clientX
    const el = e.currentTarget
    el.setPointerCapture?.(e.pointerId)
    const move = (ev: PointerEvent) => shift(start, i, ev.clientX - x0)
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const keyDrag = (i: number) => (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const dx = e.key === 'ArrowLeft' ? -24 : e.key === 'ArrowRight' ? 24 : 0
    if (!dx) return
    e.preventDefault()
    shift(measured(), i, dx)
  }
  const weights = pane.widths.length === pane.columns.length ? pane.widths : null

  return (
    <div className="pane-cols" ref={root}>
      {pane.columns.map((col, i) => {
        const tab = col.tabs.find((t) => t.id === col.active) ?? null
        const focused = col.id === pane.activeColumn
        return (
          <Fragment key={col.id}>
            {i > 0 && (
              <div
                className="pane-divider"
                role="separator"
                aria-orientation="vertical"
                aria-label={t('shell.columns.width')}
                tabIndex={0}
                onPointerDown={startDrag(i - 1)}
                onKeyDown={keyDrag(i - 1)}
              />
            )}
            <section
              className={focused ? 'pane-col pane-col-active' : 'pane-col'}
              aria-label={tab ? t('shell.columns.named', { title: tab.title }) : t('shell.columns.one')}
              style={{ flex: `${weights ? weights[i] : 1} 1 0px`, minWidth: MIN_COLUMN_PX }}
              ref={(el) => {
                if (el) colRefs.current.set(col.id, el)
                else colRefs.current.delete(col.id)
              }}
              onPointerDownCapture={() => !focused && col.active && pane.focus(col.active)}
              onFocusCapture={() => !focused && col.active && pane.focus(col.active)}
            >
              <div className="topbar pane-col-bar">
                <TabStrip tabs={col.tabs} activeId={col.active} columnId={col.id} focused={focused} className="topbar-tabs" />
              </div>
              <div className="tab-body pane-col-body">{tab && <ErrorBoundary key={tab.id}>{renderTab(tab)}</ErrorBoundary>}</div>
            </section>
          </Fragment>
        )
      })}
    </div>
  )
}
