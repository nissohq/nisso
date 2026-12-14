import { useSyncExternalStore } from 'react'
import type { ChatMessage } from '../chat/model'

// Messages to lent bots that could not be sent, when there was no place to put them back. In the memory only.

export interface Unsent {
  id: number
  text: string
  /** What `submit` takes. */
  files: string[]
  /** Where the conversation was when it was sent. */
  since: Since
}

/** The last row that was loaded by then, and how many messages of the same text it did not have yet. */
export interface Since {
  row: number
  others: number
}

const saidIn = (m: ChatMessage): string | null => (m.role === 'user' ? m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim() : null)
/** Of a message that was loaded; 0 of one that this view added. */
const rowOf = (m: ChatMessage): number => Number(/^row:(\d+)$/.exec(m.id)?.[1] ?? 0)

export const sinceNow = (msgs: readonly ChatMessage[], text: string): Since => ({
  row: Math.max(0, ...msgs.map(rowOf)),
  others: msgs.filter((m) => !rowOf(m) && saidIn(m) === text.trim()).length
})

/** Whether the loaded conversation shows that it arrived after all. */
export const arrived = (u: Unsent, msgs: readonly ChatMessage[]): boolean =>
  !!u.text.trim() && msgs.filter((m) => rowOf(m) > u.since.row && saidIn(m) === u.text.trim()).length > u.since.others

const NONE: readonly Unsent[] = []
/** By conversation; a new one by its bot. */
const all = new Map<string, readonly Unsent[]>()
const listeners = new Set<() => void>()
let seq = 0

function set(key: string, list: readonly Unsent[]): void {
  if (list.length) all.set(key, list)
  else all.delete(key)
  for (const l of listeners) l()
}

export const keepUnsent = (key: string, u: Omit<Unsent, 'id'>): void => set(key, [...(all.get(key) ?? NONE), { ...u, id: ++seq }])
/** The same words were sent again, and arrived: they are not these. */
export function sentBeside(key: string, text: string): void {
  const list = all.get(key)
  if (list?.some((u) => u.text.trim() === text.trim())) set(key, list.map((u) => (u.text.trim() === text.trim() ? { ...u, since: { ...u.since, others: u.since.others + 1 } } : u)))
}
export const dropUnsent = (key: string, id: number): void => set(key, (all.get(key) ?? NONE).filter((u) => u.id !== id))

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
export const useUnsent = (key: string): readonly Unsent[] => useSyncExternalStore(subscribe, () => all.get(key) ?? NONE)
