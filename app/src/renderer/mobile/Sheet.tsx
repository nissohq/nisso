import { ChevronLeft } from 'lucide-react'
import { AlertDialog, Dialog } from 'radix-ui'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InboxItem } from '../../shared/inbox'
import { tabRenderers, type TabContext } from '../pane/renderers'
import type { NewPaneTab, PaneTab } from '../pane/store'
import { useT } from '../i18n/I18nProvider'
import { parseHash, pushRoute } from './routes'
import { ErrorBoundary } from '../ui/ErrorBoundary'

interface TabSheet {
  id: string
  tab: NewPaneTab
  title: string
}
/** One of the phone's own, such as a form. */
interface ViewSheet {
  id: string
  title: string
  /** The address that it was opened over. */
  hash: string
  render: (view: SheetView) => ReactNode
}
type Sheet = TabSheet | ViewSheet

export interface SheetView {
  /** Closes the sheet, then does `then`: by that time the history is where it was before. False, and neither, when it is closed already. */
  close(then?: () => void): boolean
  /** While it is held, leaving it in any other way asks first. */
  hold(isHeld: boolean): void
}

/** The question before a held sheet goes; `to`: the address that was asked for meanwhile. */
interface Asking {
  id: string
  to?: string
}

export interface Sheets {
  open(tab: NewPaneTab): void
  /** Opens a sheet that is a dialog: nothing under it can be reached while it is open. */
  openView(title: string, render: ViewSheet['render']): void
  close(): void
  depth: number
}

interface Ctx extends Sheets {
  stack: Sheet[]
  rootLabel: string
  items: InboxItem[]
  retitle(id: string, title: string): void
  closeView(id: string, then?: () => void): boolean
  holdView(id: string, isHeld: boolean): void
  /** The arrow of a view sheet. */
  leaveView(id: string): void
  asking: Asking | null
  answer(isLeaving: boolean): void
}

const NONE: Ctx = { open() {}, openView() {}, closeView: () => false, holdView() {}, leaveView() {}, asking: null, answer() {}, close() {}, depth: 0, stack: [], rootLabel: '', items: [], retitle() {} }
const SheetsContext = createContext<Ctx>(NONE)

export function useSheets(): Sheets {
  const { open, openView, close, depth } = useContext(SheetsContext)
  return useMemo(() => ({ open, openView, close, depth }), [open, openView, close, depth])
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
  const topId = useRef<string | undefined>(undefined)
  topId.current = stack.at(-1)?.id
  const closing = useRef<string | undefined>(undefined)
  const afterClose = useRef<(() => void) | undefined>(undefined)

  const held = useRef(new Set<string>())
  const [asking, setAsking] = useState<Asking | null>(null)
  const stackRef = useRef(stack)
  stackRef.current = stack

  const push = useCallback((sheet: Sheet) => {
    const n = depthRef.current + 1
    depthRef.current = n
    window.history.pushState({ mSheet: n }, '')
    setStack((s) => [...s, sheet])
  }, [])
  const open = useCallback((tab: NewPaneTab) => push({ id: `sheet${seq++}`, tab, title: tab.title }), [push])
  const openView = useCallback((title: string, render: ViewSheet['render']) => push({ id: `sheet${seq++}`, title, render, hash: window.location.hash }), [push])
  const closeView = useCallback((id: string, then?: () => void) => {
    // The step back comes later: a second press until then must not take another one.
    if (topId.current !== id || closing.current === id) return false
    closing.current = id
    afterClose.current = then
    window.history.back()
    return true
  }, [])
  const holdView = useCallback((id: string, isHeld: boolean) => void (isHeld ? held.current.add(id) : held.current.delete(id)), [])
  const leaveView = useCallback((id: string) => void (held.current.has(id) ? setAsking({ id }) : closeView(id)), [closeView])
  const answer = useCallback(
    (isLeaving: boolean) => {
      setAsking(null)
      const to = asking?.to
      if (asking && isLeaving) closeView(asking.id, to === undefined ? undefined : () => pushRoute(parseHash(to)))
    },
    [asking, closeView]
  )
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
      const top = stackRef.current.at(-1)
      if (top && 'render' in top && depth < stackRef.current.length && held.current.has(top.id) && closing.current !== top.id) {
        // It is gone from the history already: it gets its entry back, and the owner is asked.
        const state = { mSheet: stackRef.current.length }
        const to = window.location.hash
        if (to === top.hash) {
          window.history.pushState(state, '')
          setAsking((a) => (a?.id === top.id ? a : { id: top.id }))
        } else {
          // An address was opened over it. Its entry becomes a second one of the sheet, before anyone reads the address, and is left.
          window.history.replaceState(state, '', top.hash)
          window.history.back()
          setAsking({ id: top.id, to })
        }
        return
      }
      setStack((s) => (depth < s.length ? s.slice(0, depth) : s))
      const then = afterClose.current
      afterClose.current = undefined
      then?.()
    }
    window.addEventListener('popstate', on)
    return () => window.removeEventListener('popstate', on)
  }, [])
  useEffect(() => setStack((s) => (s.length ? [] : s)), [tabKey])

  const value = useMemo<Ctx>(
    () => ({ open, openView, closeView, holdView, leaveView, asking, answer, close, depth: stack.length, stack, rootLabel, items, retitle }),
    [open, openView, closeView, holdView, leaveView, asking, answer, close, stack, rootLabel, items, retitle]
  )
  return <SheetsContext.Provider value={value}>{children}</SheetsContext.Provider>
}

function Body({ sheet }: { sheet: TabSheet }) {
  const { items, close, retitle } = useContext(SheetsContext)
  const tab = { ...sheet.tab, id: sheet.id } as PaneTab
  const ctx: TabContext = { items, close: () => close(), retitle: (_id, title) => retitle(sheet.id, title), retarget: () => {} }
  return <>{(tabRenderers[tab.kind] as (t: PaneTab, c: TabContext) => ReactNode)(tab, ctx)}</>
}

function View({ sheet }: { sheet: ViewSheet }) {
  const { t } = useT()
  const { closeView, holdView, leaveView, asking, answer } = useContext(SheetsContext)
  const { id } = sheet
  const view = useMemo<SheetView>(() => ({ close: (then) => closeView(id, then), hold: (isHeld) => holdView(id, isHeld) }), [closeView, holdView, id])
  useEffect(() => () => holdView(id, false), [holdView, id])
  return (
    <Dialog.Root open onOpenChange={(open) => !open && leaveView(id)}>
      {/* Not in a portal: here it gets the phone's sizes. */}
      <Dialog.Content className="m-sheet m-sheet-view" aria-describedby={undefined} onInteractOutside={(e) => e.preventDefault()}>
        <header className="m-sheet-head">
          <button type="button" className="m-back" aria-label={t('common.close')} onClick={() => leaveView(id)}>
            <ChevronLeft size={22} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <Dialog.Title className="m-sheet-title">{sheet.title}</Dialog.Title>
        </header>
        <div className="m-sheet-body">
          <ErrorBoundary resetKey={sheet.id}>{sheet.render(view)}</ErrorBoundary>
        </div>
        <AlertDialog.Root open={asking?.id === id} onOpenChange={(open) => !open && answer(false)}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="pd-backdrop" />
            <AlertDialog.Content className="pd pj-ask">
              <AlertDialog.Title className="pd-title">{t('mobile.discard.title')}</AlertDialog.Title>
              <AlertDialog.Description className="pj-ask-text">{t('mobile.discard.text')}</AlertDialog.Description>
              <div className="pj-ask-foot">
                <AlertDialog.Cancel className="pd-btn">{t('mobile.discard.keep')}</AlertDialog.Cancel>
                <button type="button" className="pd-btn pj-ask-yes" onClick={() => answer(true)}>{t('mobile.discard.go')}</button>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </Dialog.Content>
    </Dialog.Root>
  )
}

/** The top sheet, full screen above the tab bar. */
export function SheetStack() {
  const { stack, rootLabel, close } = useContext(SheetsContext)
  const top = stack.at(-1)
  if (!top) return null
  if ('render' in top) return <View key={top.id} sheet={top} />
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
