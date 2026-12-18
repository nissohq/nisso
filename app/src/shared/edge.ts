/** The edge tab: Nisso at the side of the screen, above other apps (spec 2026-12-16-edge-tab-design). */

/** Sizes in px; `maxTabShare`: how much of the display's height the tab may take. */
export const EDGE = { tabW: 46, chatW: 372, chatH: 476, gap: 10, clickPx: 5, maxTabShare: 0.7 } as const

export type EdgeSide = 'left' | 'right'
/** What the window next to the tab shows. */
export type EdgeView = { kind: 'bot'; profile: string } | { kind: 'inbox' }
export interface EdgeState {
  side: EdgeSide
  open: EdgeView | null
}
/** What the edge windows ask the main window to open. */
export type EdgeTarget =
  | { kind: 'session'; id: string; profile: string }
  | { kind: 'item'; key: string }
  | { kind: 'task'; board: string; taskId: string }
  | { kind: 'file'; path: string }

const text = (v: unknown): v is string => typeof v === 'string' && v !== ''
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null)

export function isEdgeView(v: unknown): v is EdgeView {
  const o = obj(v)
  return !!o && (o.kind === 'inbox' || (o.kind === 'bot' && text(o.profile)))
}

export function isEdgeTarget(v: unknown): v is EdgeTarget {
  const o = obj(v)
  if (!o) return false
  if (o.kind === 'session') return typeof o.id === 'string' && text(o.profile)
  if (o.kind === 'item') return text(o.key)
  if (o.kind === 'task') return text(o.board) && text(o.taskId)
  return o.kind === 'file' && text(o.path)
}

export function sameEdgeView(a: EdgeView | null, b: EdgeView | null): boolean {
  if (!a || !b) return a === b
  return a.kind === 'bot' ? b.kind === 'bot' && a.profile === b.profile : b.kind === 'inbox'
}

/** How see-through the tab is until the owner changes it (0 solid, 100 glass). */
export const EDGE_GLASS_DEFAULT = 80
