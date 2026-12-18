import type { BrowserWindow } from 'electron'

/** The edge windows as a client of the chat service: a reload of the main window does not close their conversations. */
export const EDGE_CLIENT = 'edge'

const windows = new WeakSet<object>()
const pages = new WeakSet<object>()

export function markEdgeWindow(win: BrowserWindow): void {
  windows.add(win)
  pages.add(win.webContents)
}

/** The edge tab or its chat: not "the Nisso window", and a focused one is not "the owner is looking at Nisso". */
export function isEdgeWindow(win: object): boolean {
  return windows.has(win)
}

/** The same, by the window's webContents (the sender of an IPC call). */
export function isEdgeSender(wc: object | undefined): boolean {
  return !!wc && pages.has(wc)
}

/** The window a dialog belongs to: the focused one, else the first one; never an edge window. */
export function dialogParent(focused: BrowserWindow | null, all: BrowserWindow[]): BrowserWindow | undefined {
  return focused && !isEdgeWindow(focused) ? focused : all.find((w) => !isEdgeWindow(w))
}
