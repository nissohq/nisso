import { EDGE, type EdgeSide } from '../../shared/edge'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}
export interface Display {
  id: number
  workArea: Rect
}

/** Where the owner put the tab and the chat. */
export interface EdgePlace {
  /** null: the main display. */
  displayId: number | null
  side: EdgeSide
  /** The tab's centre, as a share (0..1) of the work area's height. */
  y: number
  /** The chat's top left corner in the work area; null: next to the tab. */
  chat: { x: number; y: number } | null
}

export const DEFAULT_PLACE: EdgePlace = { displayId: null, side: 'right', y: 0.5, chat: null }

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(v, Math.max(min, max)))

/** The display the tab stands on: its own, or the main one when that is gone. */
export function displayOf(p: EdgePlace, displays: Display[], primaryId: number): Display {
  return displays.find((d) => d.id === p.displayId) ?? displays.find((d) => d.id === primaryId) ?? displays[0]
}

export function tabRect(p: EdgePlace, d: Display, height: number): Rect {
  const a = d.workArea
  const h = Math.min(Math.round(height), Math.round(a.height * EDGE.maxTabShare))
  const top = a.y + Math.round(p.y * a.height - h / 2)
  return { x: p.side === 'left' ? a.x : a.x + a.width - EDGE.tabW, y: clamp(top, a.y, a.y + a.height - h), width: EDGE.tabW, height: h }
}

const distance = (r: Rect, p: { x: number; y: number }): number =>
  Math.hypot(p.x - clamp(p.x, r.x, r.x + r.width), p.y - clamp(p.y, r.y, r.y + r.height))

const nearest = (displays: Display[], p: { x: number; y: number }): Display =>
  displays.reduce((best, x) => (distance(x.workArea, p) < distance(best.workArea, p) ? x : best))

/** The chat where the owner put it (on any of `displays`), or next to the tab; always wholly on a display. */
export function chatRect(p: EdgePlace, d: Display, tab: Rect, displays: Display[] = [d]): Rect {
  const at = p.chat
    ? { x: d.workArea.x + p.chat.x, y: d.workArea.y + p.chat.y }
    : { x: p.side === 'left' ? tab.x + tab.width + EDGE.gap : tab.x - EDGE.gap - EDGE.chatW, y: Math.round(tab.y + tab.height / 2 - EDGE.chatH / 2) }
  const a = p.chat ? nearest(displays, { x: at.x + EDGE.chatW / 2, y: at.y + EDGE.chatH / 2 }).workArea : d.workArea
  return { x: clamp(at.x, a.x, a.x + a.width - EDGE.chatW), y: clamp(at.y, a.y, a.y + a.height - EDGE.chatH), width: EDGE.chatW, height: EDGE.chatH }
}

/** The tab was let go: the nearer side of the display under the cursor. The chat stands next to it again. */
export function dropTab(_p: EdgePlace, cursor: { x: number; y: number }, tabCentreY: number, displays: Display[]): EdgePlace {
  const d = nearest(displays, cursor)
  const a = d.workArea
  return { displayId: d.id, side: cursor.x < a.x + a.width / 2 ? 'left' : 'right', y: clamp((tabCentreY - a.y) / a.height, 0, 1), chat: null }
}

export function dropChat(p: EdgePlace, chat: Rect, d: Display): EdgePlace {
  return { ...p, chat: { x: chat.x - d.workArea.x, y: chat.y - d.workArea.y } }
}
