import type { BrowserWindow } from 'electron'
import { isEdgeWindow } from './edge/edge-window'

// "Someone is looking" for chat notifications: a focused desktop window or a visible phone.
let mobileVisible: () => boolean = () => false

/** Set once the phone bridge controller exists (ChatService is created before it). */
export function setMobileVisible(fn: () => boolean): void {
  mobileVisible = fn
}

export function isAttentive(desktopFocused: () => boolean): boolean {
  return desktopFocused() || mobileVisible()
}

/** One of these windows is in front of the owner. The edge tab and its chat do not count: they show one thing only. */
export function desktopFocused(windows: BrowserWindow[]): boolean {
  return windows.some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused() && !isEdgeWindow(w))
}
