import { useEffect, useRef, type RefObject } from 'react'
import { usePane, usePaneStore } from '../pane/store'
import { TabStrip } from './TabStrip'
import '../pane/pane.css'

interface Props {
  /** The main content element, so Cmd+W closes the active tab while its content (e.g. the composer) has focus. */
  contentRef?: RefObject<HTMLElement | null>
}

/** Focus is in a field where Cmd+W must not be stolen. */
function typingTarget(el: Element | null): boolean {
  if (!el) return false
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
  if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type)
  return (el as HTMLElement).isContentEditable === true
}

/**
 * The Orca-style top tab strip: a browser tab bar above the content area only (the rail and session list run full height to its left). Each tab shows
 * its kind icon, title and a close (×); the active tab merges with the content below. A "+" opens a fresh
 * conversation. Cmd+W (the app menu's Close, see onPaneCloseRequest) closes the active tab while the tab
 * UI or its content has focus, or anywhere outside a text field; otherwise main hides the window.
 */
export function TopTabs({ contentRef }: Props) {
  const store = usePaneStore()
  const pane = usePane()
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const off = window.nisso?.onPaneCloseRequest?.(() => {
      const s = store.getState()
      if (!s.active) return false
      const focused = document.activeElement
      const inside = !!focused && (!!root.current?.contains(focused) || !!contentRef?.current?.contains(focused) || !!focused.closest?.('.pane-cols'))
      if (!inside && typingTarget(focused)) return false
      store.close(s.active)
      return true
    })
    return () => off?.()
  }, [store, contentRef])

  // Split: every column carries its own strip (PaneColumns); this bar is only the flat, single-column one.
  if (!pane.page && pane.columns.length > 1) return null
  return (
    <div className="topbar" ref={root}>
      <TabStrip className="topbar-tabs" tabs={pane.tabs} activeId={pane.active} columnId={pane.columns.length === 1 ? pane.columns[0].id : undefined} />
    </div>
  )
}
