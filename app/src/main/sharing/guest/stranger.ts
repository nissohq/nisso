// What a lent bot's conversation may put before the renderer: the host is a stranger, so everything it sends is taken
// apart and only what the chat screen reads is put together again, cut to a size.
import type { StoredRow } from '../../../shared/chat'
import { GUEST_EVENTS } from '../../../shared/sharing-protocol'
import { line } from './answers'

const ROWS = 1000
const TEXT = 200_000
/** The screen shows 20 000 characters of a tool's result. */
const RESULT = 40_000
const ARGS = 20_000
const CALLS = 100
/** Of all the rows of one load. */
const LOAD_TEXT = 2_000_000
const LOAD_CALLS = 2000
const SHORT = 2000
const QUESTIONS = 20
/** 2096, in seconds: a later time is no date any more. */
const LAST_TIME = 4_000_000_000

type Bag = Record<string, unknown>
const bag = (v: unknown): Bag => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Bag) : {})
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Math.abs(v) <= 1e12 ? v : undefined)
/** An id or a name: a number too. */
const word = (v: unknown): string | undefined => (typeof v === 'string' ? v.slice(0, 200) : num(v)?.toString())

/** As JSON; undefined when it is too long, too deep, or nothing. */
function json(v: unknown, max: number): string | undefined {
  try {
    const s = JSON.stringify(v)
    return s !== undefined && s.length <= max ? s : undefined
  } catch {
    return undefined
  }
}

function parsed(v: unknown): unknown {
  try {
    return typeof v === 'string' ? JSON.parse(v) : v
  } catch {
    return null
  }
}

/** Without the fields that are undefined. */
const some = (o: Bag): Bag => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

/** Seconds since 1970, or null. */
export const timeOf = (v: unknown): number | null => {
  const n = num(v)
  return n !== undefined && n >= 0 && n < LAST_TIME ? n : null
}

// ---- rows

/** The calls in one row; none whose id was `seen` before. */
function callsOf(v: unknown, seen: Set<string>): Bag[] | null {
  const out: Bag[] = []
  for (const c of list(parsed(v)).slice(0, CALLS)) {
    const call = bag(c)
    const fn = bag(call.function)
    const id = word(call.id)
    const name = word(fn.name ?? call.name)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const args = fn.arguments ?? call.arguments
    out.push({ id, function: { name, arguments: (typeof args === 'string' && args.length <= ARGS ? args : json(bag(args), ARGS)) ?? '{}' } })
  }
  return out.length ? out : null
}

const ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'tool', 'system'])

/** The newest of the rows, as many as one load may bring; `left`: there were older ones, which "older" brings. */
export function newestRows(rows: readonly StoredRow[]): { rows: StoredRow[]; left: boolean } {
  const ids = new Set<number>()
  const calls = new Set<string>()
  const out: StoredRow[] = []
  let texts = 0
  let called = 0
  let left = false
  for (const r of [...rows].reverse()) {
    // The same one twice would break the list on screen.
    if (!ROLES.has(r.role) || !Number.isSafeInteger(r.id) || ids.has(r.id)) continue
    if (out.length >= ROWS) {
      left = true
      break
    }
    const keep = {
      reasoning: text(r.reasoning ?? r.reasoning_content, TEXT),
      display_kind: text(r.display_kind, 50),
      display_content: text(r.display_content, TEXT)
    }
    const content = text(r.content, r.role === 'tool' ? RESULT : TEXT) ?? null
    const tool_calls = callsOf(r.tool_calls, calls)
    texts += [content, keep.reasoning, keep.display_content].reduce((n, t) => n + (t?.length ?? 0), 0) + (tool_calls ? JSON.stringify(tool_calls).length : 0)
    called += tool_calls?.length ?? 0
    // One at least, so that "older" gets on.
    if (out.length && (texts > LOAD_TEXT || called > LOAD_CALLS)) {
      left = true
      break
    }
    ids.add(r.id)
    out.push({
      id: r.id,
      role: r.role,
      content,
      tool_calls,
      tool_name: word(r.tool_name) ?? null,
      tool_call_id: word(r.tool_call_id) ?? null,
      timestamp: timeOf(r.timestamp) ?? 0,
      ...some(keep)
    })
  }
  return { rows: out.reverse(), left }
}

export const rowsOf = (rows: readonly StoredRow[]): StoredRow[] => newestRows(rows).rows

// ---- events

/** The text of a message; pictures in it are left out, as they would be loaded. */
function message(v: unknown): string | undefined {
  if (typeof v === 'string') return v.slice(0, TEXT)
  if (!Array.isArray(v)) return undefined
  const parts = v.map((x) => (typeof x === 'string' ? x : text(bag(x).text, TEXT))).filter((x) => x !== undefined)
  return parts.length ? parts.join('\n').slice(0, TEXT) : undefined
}

const title = line(500)

function tool(p: Bag): Bag | null {
  const tool_id = word(p.tool_id)
  if (!tool_id) return null
  const args = json(bag(p.args), ARGS)
  return some({
    tool_id,
    name: word(p.name),
    args: args === undefined || args === '{}' ? undefined : JSON.parse(args),
    summary: text(p.summary, SHORT),
    context: text(p.context, SHORT)
  })
}

function toolDone(p: Bag): Bag | null {
  const start = tool(p)
  if (!start) return null
  const raw = p.result ?? p.result_text
  const result = typeof raw === 'string' ? raw.slice(0, RESULT) : raw && typeof raw === 'object' ? json(raw, RESULT) ?? '…' : undefined
  return some({ ...start, result, is_error: p.is_error === true || bag(raw).error ? true : undefined, duration_s: num(p.duration_s) })
}

const said = (p: Bag): Bag => some({ text: message(p.text) })
const nothing = (): Bag => ({})

/** Each event of GUEST_EVENTS; null for one that cannot be used. A question's id is the caller's to change. */
const EVENTS: Record<string, (p: Bag) => Bag | null> = {
  'message.start': nothing,
  'message.delta': (p) => some({ ...said(p), offset: num(p.offset), segment: num(p.segment) }),
  'message.interim': (p) => some({ ...said(p), already_streamed: p.already_streamed === true || undefined, segment: num(p.segment) }),
  'message.complete': (p) => some({ ...said(p), reasoning: text(p.reasoning, TEXT), status: p.status === 'error' ? 'error' : undefined }),
  'reasoning.delta': (p) => some({ text: text(p.text, TEXT) }),
  'reasoning.available': (p) => some({ text: text(p.text, TEXT) }),
  'tool.start': tool,
  'tool.complete': toolDone,
  error: nothing,
  'session.title': (p) => (typeof p.title === 'string' ? { title: title.parse(p.title) } : null),
  resync: nothing,
  readonly: (p) => ({ readOnly: p.readOnly === 'oldRules' || p.readOnly === 'automatic' ? p.readOnly : 'elsewhere' }),
  forwarded: nothing,
  'request.cancel': (p) => (word(p.id) ? { id: word(p.id) } : null)
}

/** Null for an event that is not to be passed on. */
export function eventPayload(type: string, payload: unknown): Bag | null {
  return GUEST_EVENTS.has(type) && Object.hasOwn(EVENTS, type) ? EVENTS[type](bag(payload)) : null
}

// ---- questions

export interface ClarifyParams {
  questions: { qid: string; question: string; choices: string[] }[]
}

const questionsOf = (params: unknown): Bag[] => {
  const p = bag(params)
  const raw = Array.isArray(p.questions) ? p.questions : p.question ? [p] : []
  return raw.slice(0, QUESTIONS).map(bag)
}

/** As ClarifyCard reads them. The names are ours (q1, q2, ...): the card keys an object by them. */
export function clarifyParams(params: unknown): ClarifyParams {
  return {
    questions: questionsOf(params).map((q, i) => {
      const choices = list(q.choices).map(word).filter((c) => c !== undefined)
      return { qid: `q${i + 1}`, question: text(q.question, SHORT) ?? '', choices: [...new Set(choices)].slice(0, QUESTIONS) }
    })
  }
}

/** The host's own names of the same questions, in the same order. */
export const clarifyNames = (params: unknown): string[] => questionsOf(params).map((q, i) => word(q.qid ?? q.id) ?? `q${i + 1}`)

/** The card's answer, as the host asked for it. */
export function clarifyAnswer(answer: unknown, names: readonly string[]): Bag {
  const a = bag(answer)
  if (!('answers' in a)) return a
  const given = bag(a.answers)
  // Not by assignment: one may be called __proto__.
  return { ...a, answers: Object.fromEntries(names.map((n, i) => [n, given[`q${i + 1}`]]).filter(([, v]) => v !== undefined)) }
}
