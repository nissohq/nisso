import { useSyncExternalStore } from 'react'
import { attachmentName, splitUserText, type ChatMessage } from '../chat/model'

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

/** Words as a loaded message shows them, so without `@file:` that was typed; where nothing else was, `files` has those. */
function wordsOf(raw: string): { text: string; files: string[] } {
  const { text, files } = splitUserText(raw)
  return { text, files: text ? [] : files }
}
const saidIn = (m: ChatMessage): ReturnType<typeof wordsOf> | null => (m.role === 'user' ? wordsOf(m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')) : null)
/** Of a message that was loaded; 0 of one that this view added. */
const rowOf = (m: ChatMessage): number => Number(/^row:(\d+)$/.exec(m.id)?.[1] ?? 0)

/** The name of a file here, and what it is when the engine had one of that name already and added a number. */
const namesOf = (path: string): string[] => {
  const name = attachmentName(path).normalize('NFC')
  return [name, name.replace(/-\d+(\.[^.]*)?$/, '$1')]
}
/** All of the files that went with it are in this message: each copy there stands for one. */
function hasFiles(all: readonly string[], files: readonly string[]): boolean {
  const there = [...all]
  return files.every((f) => {
    const at = there.findIndex((x) => namesOf(x).includes(namesOf(f)[0]))
    if (at >= 0) there.splice(at, 1)
    return at >= 0
  })
}
function isIt(m: ChatMessage, text: string, files: readonly string[]): boolean {
  const [there, sent] = [saidIn(m), wordsOf(text)]
  return !!there && there.text === sent.text && hasFiles([...(m.files ?? []), ...there.files], [...files, ...sent.files])
}

/** `msgs`: of a conversation that is loaded; of any other it says nothing. `files`: those that go with it, where they are to count. */
export const sinceNow = (msgs: readonly ChatMessage[], text: string, files: readonly string[] = []): Since => ({
  row: Math.max(0, ...msgs.map(rowOf)),
  others: msgs.filter((m) => !rowOf(m) && !m.isRefused && isIt(m, text, files)).length
})

/** Whether the loaded conversation shows that it arrived after all. `u.text` may be empty where the files alone are a message. */
export const isShown = (u: Pick<Unsent, 'text' | 'since'> & { files?: readonly string[] }, msgs: readonly ChatMessage[]): boolean =>
  msgs.filter((m) => rowOf(m) > u.since.row && isIt(m, u.text, u.files ?? [])).length > u.since.others
export const arrived = (u: Unsent, msgs: readonly ChatMessage[]): boolean => !!u.text.trim() && isShown({ text: u.text, since: u.since }, msgs)
/** The bubble of a message that this view added is still there. */
export const hasBubble = (text: string, msgs: readonly ChatMessage[]): boolean => msgs.some((m) => !rowOf(m) && isIt(m, text, []))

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
