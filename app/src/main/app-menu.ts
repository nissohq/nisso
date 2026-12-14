import type { MenuItemConstructorOptions } from 'electron'
import { tMain } from './i18n'

/**
 * Pure: no electron import (types only). The app menu replaces Electron's default one so Cmd+W
 * is ours: it first asks the renderer to close the active pane tab, and hides the window only
 * if the renderer did not (no tab open, or focus in a text field outside the pane).
 */
export function menuTemplate(opts: { isPackaged: boolean; onClose: () => void }): MenuItemConstructorOptions[] {
  const view: MenuItemConstructorOptions[] = opts.isPackaged
    ? [{ role: 'togglefullscreen' }]
    : [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }]
  return [
    { role: 'appMenu' },
    {
      label: tMain('menu.file'),
      submenu: [{ id: 'pane-close', label: tMain('menu.close'), accelerator: 'CmdOrCtrl+W', click: () => opts.onClose() }]
    },
    { role: 'editMenu' },
    { label: tMain('menu.view'), submenu: view },
    { label: tMain('menu.window'), submenu: [{ role: 'minimize' }, { role: 'zoom' }] }
  ]
}

export interface CloseTarget {
  /** Sends the close request (with its id) to the renderer. */
  send(id: number): void
  /** Close-to-hide, as the window's close button. */
  hide(): void
}

export const PANE_CLOSE_TIMEOUT_MS = 300

/**
 * Request/response for the Close (Cmd+W) menu item: the renderer answers `result(id, handled)`;
 * not handled, or no answer within the timeout, hides the window.
 */
export function createPaneCloseBroker(timeoutMs = PANE_CLOSE_TIMEOUT_MS) {
  let seq = 0
  const pending = new Map<number, { target: CloseTarget; timer: ReturnType<typeof setTimeout> }>()
  const settle = (id: number, handled: boolean) => {
    const p = pending.get(id)
    if (!p) return
    pending.delete(id)
    clearTimeout(p.timer)
    if (!handled) p.target.hide()
  }
  return {
    request(target: CloseTarget): void {
      const id = ++seq
      pending.set(id, { target, timer: setTimeout(() => settle(id, false), timeoutMs) })
      try {
        target.send(id)
      } catch {
        settle(id, false)
      }
    },
    result(id: unknown, handled: unknown): void {
      if (typeof id === 'number') settle(id, handled === true)
    }
  }
}
