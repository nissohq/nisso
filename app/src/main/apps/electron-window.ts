import { BrowserWindow, session } from 'electron'
import { allowAppNavigation, type AppWinLike } from './windows'

const appWindows = new WeakSet<object>()

/** True for a published app's window: a focused one must not count as "the user is looking at the engine". */
export function isPublishedAppWindow(win: object): boolean {
  return appWindows.has(win)
}

/** A published app's window: its own session partition, no Node, sandboxed, no permissions, no preload, no webview. */
export function createSandboxedAppWindow(o: { title: string; partition: string }): AppWinLike {
  const ses = session.fromPartition(o.partition)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 480,
    minHeight: 360,
    title: o.title,
    show: false,
    webPreferences: {
      partition: o.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false
    }
  })
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  appWindows.add(win)
  // The window carries the app's title, not whatever the page calls itself.
  win.on('page-title-updated', (e) => e.preventDefault())
  return win as unknown as AppWinLike
}

/** The capture window gets the same lockdown as an app window: no new windows, no leaving the page, no webview. */
export function lockCaptureWindow(
  win: { webContents: { setWindowOpenHandler(cb: () => { action: 'deny' }): void; on(ev: string, cb: (e: { preventDefault(): void }, url?: string) => void): void } },
  url: string
): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const guard = (e: { preventDefault(): void }, to?: string): void => {
    if (!to || !allowAppNavigation(to, url)) e.preventDefault()
  }
  win.webContents.on('will-navigate', guard)
  win.webContents.on('will-redirect', guard)
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
}

const CAPTURE_TIMEOUT_MS = 8000

/** A PNG (480 px wide) of an app page, taken in a hidden, sandboxed window; null on any failure or timeout. */
export async function captureThumbnail(url: string): Promise<Buffer | null> {
  const partition = 'published-app-capture'
  const ses = session.fromPartition(partition)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  const win = new BrowserWindow({
    width: 1024,
    height: 640,
    show: false,
    webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, offscreen: false }
  })
  lockCaptureWindow(win, url)
  try {
    const done = (async () => {
      await win.loadURL(url)
      await new Promise((r) => setTimeout(r, 600))
      const img = await win.webContents.capturePage()
      if (img.isEmpty()) return null
      return img.resize({ width: 480 }).toPNG()
    })()
    return await Promise.race([done, new Promise<null>((r) => setTimeout(() => r(null), CAPTURE_TIMEOUT_MS))])
  } catch {
    return null
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}
