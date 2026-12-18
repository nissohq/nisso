import type { BrowserWindow } from 'electron'
import { openExternalChecked } from './ipc'
import { allowNavigation, refuseFrameNavigation } from './navigation'

/** A window of ours only ever shows our own renderer: no new windows, no navigation away, no <webview>. */
export function lockOwnWindow(win: BrowserWindow, devUrl: string | undefined): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalChecked(url).catch(() => {})
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!allowNavigation(url, win.webContents.getURL(), devUrl)) e.preventDefault()
  })
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  if (devUrl) {
    // Dev only: the renderer is served from localhost, which the pane's url frames may load; never its own origin.
    win.webContents.on('will-frame-navigate', (e) => {
      if (refuseFrameNavigation(e.url, e.isMainFrame, devUrl)) e.preventDefault()
    })
  }
}
