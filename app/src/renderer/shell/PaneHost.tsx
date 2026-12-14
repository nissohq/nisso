import { createContext, useContext } from 'react'
import type { NewPaneTab, OpenOpts } from '../pane/store'

/** Lets any page open things in the app-level right Pane (tabs and columns live in the PaneStore). */
export interface PaneHost {
  /** Opens an inbox item as a tab (waits for it if it is not in the inbox yet). */
  openItem(key: string): void
  openTask(board: string, taskId: string): void
  /** Opens any tab; `newColumn` puts it in a new column (at most 3). */
  open(tab: NewPaneTab, opts?: OpenOpts): void
  /** Closes the given tab, or the active one. */
  close(tabId?: string): void
  /** Inbox key of the active tab, if it is an item. */
  selectedKey: string | null
}

const PaneHostContext = createContext<PaneHost | null>(null)

export const PaneHostProvider = PaneHostContext.Provider

export function usePaneHost(): PaneHost {
  const host = useContext(PaneHostContext)
  if (!host) throw new Error('usePaneHost must be used inside PaneHostProvider')
  return host
}

/** The pane host when there is one (chat and detail views also render in tests and outside the shell). */
export function useOptionalPaneHost(): PaneHost | null {
  return useContext(PaneHostContext)
}
