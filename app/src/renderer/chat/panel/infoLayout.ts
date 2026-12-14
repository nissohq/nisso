// Layout and persistence of the chat Info panel: its four tabs, the 360 / 584 px widths and the
// resizable left edge. Pure helpers, the InfoSidebar and ChatView build on them.
import type { InfoTab } from './infoTab'

export const INFO_TABS: readonly InfoTab[] = ['tasks', 'artifacts', 'browser', 'screen']
export const TAB_KEY = 'nisso.infoTab'
export const WIDTH_KEY = 'nisso.infoWidth'

/** The panel's width on Tasks / Artifacts. */
export const NARROW_WIDTH = 360
/** The default width on the two live tabs (Browser, Screen). */
export const LIVE_WIDTH = 584
/** The chat column never gets narrower than this when the panel is resized. */
export const CHAT_MIN_WIDTH = 400

export function isLiveTab(tab: InfoTab): boolean {
  return tab === 'browser' || tab === 'screen'
}

export function readTab(): InfoTab {
  try {
    const v = localStorage.getItem(TAB_KEY)
    return INFO_TABS.find((t) => t === v) ?? 'tasks'
  } catch {
    return 'tasks'
  }
}

export function writeTab(tab: InfoTab): void {
  try {
    localStorage.setItem(TAB_KEY, tab)
  } catch {
    /* per-viewer convenience only */
  }
}

/** Widest the panel may be in a chat of `available` px: the chat keeps CHAT_MIN_WIDTH, the panel keeps NARROW_WIDTH. */
export function maxWidth(available: number): number {
  return Math.max(NARROW_WIDTH, available - CHAT_MIN_WIDTH)
}

export function clampWidth(width: number, available: number): number {
  return Math.round(Math.min(maxWidth(available), Math.max(NARROW_WIDTH, width)))
}

/** The remembered width of the live tabs (a dragged width), or the 584 px default. */
export function readWidth(): number {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(n) && n >= NARROW_WIDTH ? Math.round(n) : LIVE_WIDTH
  } catch {
    return LIVE_WIDTH
  }
}

export function writeWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(width)))
  } catch {
    /* per-viewer convenience only */
  }
}

/** The width the panel asks for on `tab`; CSS still caps it so the chat keeps CHAT_MIN_WIDTH. */
export function panelWidth(tab: InfoTab, liveWidth: number): number {
  return isLiveTab(tab) ? liveWidth : NARROW_WIDTH
}
