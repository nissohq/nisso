import { createContext, type ReactNode } from 'react'
import { LIMITS } from '../../ui/heavy'
import { drawStranger } from '../../ui/Markdown'

// Strangers' texts are parsed here and nowhere else, so that all of them together cannot keep the window busy, nor fill
// it. Own conversations have nothing to do with it.

/** A text on the screen. */
export interface StrangerText {
  el: Element
  text: string
  show: (drawn: ReactNode) => void
  /** Null: plain. */
  drawn: ReactNode
  /** The text that was parsed last, and what it costs to draw; null: never. */
  parsed: string | null
  cost: number
  /** It was too much. */
  over: boolean
}

const waits = (x: StrangerText): boolean => x.text !== x.parsed && !(x.over && x.text.startsWith(x.parsed!))

/** The texts of one conversation. The newest are drawn, as many as `LIMITS.conversation` allows; the others stay plain. */
export class StrangerTexts {
  #all = new Set<StrangerText>()
  #sorted: StrangerText[] | null = null

  add(el: Element, show: StrangerText['show']): StrangerText {
    const x: StrangerText = { el, text: '', show, drawn: null, parsed: null, cost: 0, over: false }
    this.#all.add(x)
    this.#sorted = null
    return x
  }

  remove(x: StrangerText): void {
    this.#all.delete(x)
    this.#sorted = null
    this.changed()
  }

  changed(): void {
    gate.want(this)
  }

  #newestFirst(): StrangerText[] {
    return (this.#sorted ??= [...this.#all].sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1)))
  }

  /** The text to parse next: one that is not drawn yet before one that has only grown. */
  next(): StrangerText | null {
    let left = LIMITS.conversation
    let grown: StrangerText | null = null
    for (const x of this.#newestFirst()) {
      left -= x.cost
      if (left < 0) break
      if (waits(x) || (!x.drawn && !x.over)) {
        if (!x.drawn) return x
        grown ??= x
      }
    }
    return grown
  }

  parse(x: StrangerText): void {
    const r = drawStranger(x.text)
    x.parsed = x.text
    x.over = !r
    x.cost = r?.cost ?? 0
    x.drawn = r?.element ?? null
    x.show(x.drawn)
    // What was there before makes way for what is newer.
    let left = LIMITS.conversation
    for (const y of this.#newestFirst()) {
      left -= y.cost
      if (left >= 0 || !y.drawn) continue
      y.drawn = null
      y.show(null)
    }
  }
}

/** A pause is this many times as long as the work before it; the work is cut into pieces of about so many ms. */
const REST = 4
const PIECE = 10

export const gate = {
  now: (): number => performance.now(),
  want(c: StrangerTexts): void {
    wanting.add(c)
    if (timer !== null || soon) return
    soon = true
    // All that is put on the screen at once asks before the newest of it is looked for.
    queueMicrotask(() => {
      soon = false
      work()
    })
  },
  /** Test hook. */
  reset(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
    spent = restUntil = 0
  }
}

const wanting = new Set<StrangerTexts>()
let soon = false
let timer: ReturnType<typeof setTimeout> | null = null
let spent = 0
let restUntil = 0

function work(): void {
  if (timer !== null) return
  for (const c of wanting) {
    const rest = restUntil - gate.now()
    if (rest > 0) {
      timer = setTimeout(() => {
        timer = null
        work()
      }, rest)
      return
    }
    wanting.delete(c)
    const x = c.next()
    if (!x) continue
    const began = gate.now()
    c.parse(x)
    spent += gate.now() - began
    if (spent >= PIECE) {
      restUntil = gate.now() + REST * spent
      spent = 0
    }
    wanting.add(c) // to the end: the loop gets to it again, after the other conversations
  }
}

export const StrangerTextsContext = createContext(new StrangerTexts())
