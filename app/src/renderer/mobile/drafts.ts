import { onFlush } from './flush'

/**
 * Inside the iPhone app only: iOS ends a page in the background to have its memory, and the app then loads it again at the same
 * place. What was typed there and not sent is put back. In the session's storage: it goes with the view, never to the disk.
 */
const KEY = 'nisso.mobile.typed'
const EVERY_MS = 1000
/** So long the fields may take to be there again. */
const WITHIN_MS = 30_000

interface Typed {
  hash: string
  fields: Record<string, string>
}

/** By class and order: the words on a field may come later, with the name of the bot. */
function fieldsHere(): [string, HTMLTextAreaElement][] {
  const seen = new Map<string, number>()
  return [...document.querySelectorAll('textarea')].map((el) => {
    const n = seen.get(el.className) ?? 0
    seen.set(el.className, n + 1)
    return [`${el.className}:${n}`, el]
  })
}

function put(el: HTMLTextAreaElement, text: string): void {
  // Past React, which else would not hear of it.
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export function keepDrafts(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): () => void {
  let before: Typed | null = null
  try {
    before = JSON.parse(storage.getItem(KEY) ?? 'null') as Typed | null
  } catch {
    /* nothing to put back */
  }
  let last = ''
  const until = Date.now() + WITHIN_MS

  function putBack(): void {
    if (!before) return
    if (before.hash !== window.location.hash || Date.now() > until) return void (before = null)
    for (const [name, el] of fieldsHere()) {
      const text = before.fields[name]
      if (text === undefined) continue
      delete before.fields[name]
      if (!el.value) put(el, text)
    }
    if (!Object.keys(before.fields).length) before = null
  }

  function save(): void {
    putBack()
    // What waits to be put back is still typed.
    const fields = { ...before?.fields, ...Object.fromEntries(fieldsHere().flatMap(([name, el]) => (el.value ? [[name, el.value]] : []))) }
    const now = Object.keys(fields).length ? JSON.stringify({ hash: window.location.hash, fields } satisfies Typed) : ''
    if (now === last) return
    last = now
    try {
      if (now) storage.setItem(KEY, now)
      else storage.removeItem(KEY)
    } catch {
      /* no room */
    }
  }
  const timer = setInterval(save, EVERY_MS)
  const off = onFlush(save)
  return () => {
    clearInterval(timer)
    off()
  }
}
