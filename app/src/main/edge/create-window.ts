import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import type { EdgeSide } from '../../shared/edge'
import { lockOwnWindow } from '../own-window'
import type { EdgeWin } from './controller'
import { markEdgeWindow } from './edge-window'
import type { Rect } from './geometry'
import { setTabGlass } from './glass'

/** macOS tells of a move all the while the window is dragged. */
const SETTLED_MS = 250

export interface EdgePage {
  /** The packaged index.html. */
  file: string
  devUrl?: string
}

/** A borderless window above every app, on every Space (what was tried: the spec's Trial). */
function createPanel(view: 'tab' | 'chat', page: EdgePage): BrowserWindow {
  const win = new BrowserWindow({
    type: 'panel',
    show: false,
    width: 46,
    height: 46,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: view === 'chat',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    acceptFirstMouse: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A hidden chat goes on with the answer that it shows.
      backgroundThrottling: false
    }
  })
  markEdgeWindow(win)
  lockOwnWindow(win, page.devUrl)
  win.setAlwaysOnTop(true, 'floating')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  const query = { view: `edge-${view}` }
  if (page.devUrl) void win.loadURL(`${page.devUrl}?${new URLSearchParams(query)}`)
  else void win.loadFile(page.file, { query })
  return win
}

export interface TabWin extends EdgeWin {
  /** Liquid Glass behind its page, for a tab at that side of the screen. */
  setGlass(on: boolean, side: EdgeSide): void
}

function wrap(win: BrowserWindow): EdgeWin {
  return {
    setBounds: (r: Rect) => win.setBounds(r),
    getBounds: () => win.getBounds(),
    showInactive: () => win.showInactive(),
    showFocused: () => {
      win.showInactive()
      win.focus()
      win.webContents.focus()
    },
    hide: () => win.hide(),
    destroy: () => win.destroy(),
    isDestroyed: () => win.isDestroyed()
  }
}

/** `onHidden`: macOS took it away with the whole app. */
export function createTabWindow(page: EdgePage, onHidden: () => void): TabWin {
  const win = createPanel('tab', page)
  win.webContents.on('render-process-gone', () => !win.isDestroyed() && win.webContents.reload())
  // Only the app itself takes it away (Settings, quit).
  win.on('close', (e) => e.preventDefault())
  win.on('hide', () => !win.isDestroyed() && !win.isVisible() && onHidden())
  let now = ''
  return {
    ...wrap(win),
    setGlass: (on, side) => {
      const next = on ? side : ''
      if (next === now || win.isDestroyed()) return
      now = next
      setTabGlass(win, on, side)
    }
  }
}

/** `onClose`: Cmd+W. */
export function createChatWindow(page: EdgePage, onMoved: (r: Rect) => void, onGone: () => void, onClose: () => void, onHidden: () => void): EdgeWin {
  const win = createPanel('chat', page)
  let timer: ReturnType<typeof setTimeout> | undefined
  win.on('move', () => {
    clearTimeout(timer)
    timer = setTimeout(() => !win.isDestroyed() && win.isVisible() && onMoved(win.getBounds()), SETTLED_MS)
  })
  win.on('close', (e) => {
    e.preventDefault()
    onClose()
  })
  win.on('hide', () => !win.isVisible() && onHidden())
  win.webContents.on('render-process-gone', onGone)
  return wrap(win)
}
