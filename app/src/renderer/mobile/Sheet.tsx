import { ChevronLeft } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InboxItem } from '../../shared/inbox'
import { tabRenderers, type TabContext } from '../pane/renderers'
import type { NewPaneTab, PaneTab } from '../pane/store'
import { ErrorBoundary } from '../ui/ErrorBoundary'

interface Sheet {
  id: string
  tab: NewPaneTab
  title: string
}

export interface Sheets {
  open(tab: NewPaneTab): void
  close(): void
  depth: number
}

interface Ctx extends Sheets {
  stack: Sheet[]
  rootLabel: string
  items: InboxItem[]
  retitle(id: string, title: string): void
}

const NONE: Ctx = { open() {}, close() {}, depth: 0, stack: [], rootLabel: '', items: [], retitle() {} }
const SheetsContext = createContext<Ctx>(NONE)

export function useSheets(): Sheets {
  const { open, close, depth } = useContext(SheetsContext)
  return useMemo(() => ({ open, close, depth }), [open, close, depth])
}

let seq = 0

/**
 * In-memory stack of full-screen sheets (a tab of the desktop pane, shown on top of the phone screen). Each open
 * pushes one history entry (`{ mSheet: depth }`, hash unchanged) so the iOS back button and swipe pop one sheet.
 * `tabKey` is the current tab: when it changes the stack is dropped. Sheets are not restored after a reload.
 */
export function SheetsProvider({ tabKey, rootLabel, items, children }: { tabKey: string; rootLabel: string; items: InboxItem[]; children: ReactNode }) {
  const [stack, setStack] = useState<Sheet[]>([])
  const depthRef = useRef(0)
  depthRef.current = stack.length

  const open = useCallback((tab: NewPaneTab) => {
    const n = depthRef.current + 1
    depthRef.current = n
    window.history.pushState({ mSheet: n }, '')
    setStack((s) => [...s, { id: `sheet${seq++}`, tab, title: tab.title }])
  }, [])
  const close = useCallback(() => {
    if (depthRef.current > 0) window.history.back()
  }, [])
  const retitle = useCallback((id: string, title: string) => {
    setStack((s) => s.map((x) => (x.id === id ? { ...x, title } : x)))
  }, [])

  useEffect(() => {
    // A reload keeps the history entry's state but not the stack: forget the stale marker.
    if ((window.history.state as { mSheet?: number } | null)?.mSheet) window.history.replaceState(null, '')
    const on = (e: PopStateEvent): void => {
      const depth = (e.state as { mSheet?: number } | null)?.mSheet ?? 0
      // A sheet entry left behind by a navigation that cleared the stack: no sheet to show, step over it.
      if (depth > 0 && depthRef.current === 0) {
        window.history.back()
        return
      }
      setStack((s) => (depth < s.length ? s.slice(0, depth) : s))
    }
    window.addEventListener('popstate', on)
    return () => window.removeEventListener('popstate', on)
  }, [])
  useEffect(() => setStack((s) => (s.length ? [] : s)), [tabKey])

  const value = useMemo<Ctx>(
    () => ({ open, close, depth: stack.length, stack, rootLabel, items, retitle }),
    [open, close, stack, rootLabel, items, retitle]
  )
  return <SheetsContext.Provider value={value}>{children}</SheetsContext.Provider>
}

function Body({ sheet }: { sheet: Sheet }) {
  const { items, close, retitle } = useContext(SheetsContext)
  const tab = { ...sheet.tab, id: sheet.id } as PaneTab
  const ctx: TabContext = { items, close: () => close(), retitle: (_id, title) => retitle(sheet.id, title), retarget: () => {} }
  return <>{(tabRenderers[tab.kind] as (t: PaneTab, c: TabContext) => ReactNode)(tab, ctx)}</>
}

/** The top sheet, full screen above the tab bar. */
export function SheetStack() {
  const { stack, rootLabel, close } = useContext(SheetsContext)
  const top = stack.at(-1)
  if (!top) return null
  const parent = stack.length > 1 ? stack[stack.length - 2].title : rootLabel
  return (
    <section className="m-sheet" aria-label={top.title}>
      <header className="m-sheet-head">
        <button type="button" className="m-back" aria-label={parent} onClick={close}>
          <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
        </button>
        {/* A task's own heading shows its whole title right below. */}
        {top.tab.kind !== 'task' && <span className="m-sheet-title">{top.title}</span>}
      </header>
      <div className="m-sheet-body">
        <ErrorBoundary resetKey={top.id}>
          <Body sheet={top} />
        </ErrorBoundary>
      </div>
    </section>
  )
}
