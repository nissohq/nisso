import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import type { EdgeSide } from '../../shared/edge'

/** The glass inside the tab's window (px): its corners, the free space above and below, and how far it goes past the screen's edge. */
const RADIUS = 16
const FREE = 20
const PAST = 24

interface Native {
  setGlass(handle: Buffer, radius: number, top: number, left: number, right: number): number
}

let native: Native | null | undefined

/** native/glass, built by scripts/make-glass.sh; null when it is not there: the tab is then see-through without glass. */
function load(): Native | null {
  if (native !== undefined) return native
  const dir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'build')
  try {
    native = createRequire(import.meta.url)(join(dir, 'glass.node')) as Native
  } catch (e) {
    console.warn('[edge] no glass:', e instanceof Error ? e.message : e)
    native = null
  }
  return native
}

/** macOS's Liquid Glass behind the tab's page (a blur before macOS 26). Its corners at the screen's edge are out of the window. */
export function setTabGlass(win: BrowserWindow, on: boolean, side: EdgeSide): void {
  load()?.setGlass(win.getNativeWindowHandle(), on ? RADIUS : -1, FREE, side === 'left' ? PAST : 0, side === 'right' ? PAST : 0)
}
