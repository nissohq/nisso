import type { ThreadMessageLike } from '@assistant-ui/react'
import type { ChatEvent, StoredRow } from '../../shared/chat'
import { translateLive } from '../../shared/i18n/errors'
import { stripNotes, stripProjectParts } from '../../shared/projects'
import { questionNotices } from '../../shared/question-note'

export type ToolPart = {
  type: 'tool-call'
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  argsText: string
  result?: unknown
  isError?: boolean
  summary?: string
  durationS?: number
  imagePath?: string
}
export type ImagePart = { type: 'image'; path?: string; url?: string }
export type Part = { type: 'text'; text: string } | { type: 'reasoning'; text: string } | ImagePart | ToolPart

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  parts: Part[]
  status: 'complete' | 'pending' | 'error'
  createdAt?: number
  /** Stream bookkeeping (live messages only): the next delta must open a new text part. */
  sealed?: boolean
  /** Stream bookkeeping: segment and end offset of the last applied delta, for de-duplication. */
  cursor?: { segment: number; end: number }
  /** Stream bookkeeping: interim segments already sealed (a re-sent seal is dropped). */
  sealedSegments?: number[]
  /**
   * A user message sent into the running turn (`session.steer`). 'waiting': the turn has not taken it yet, so
   * the reply keeps growing above it; 'ready': a tool batch finished, the next model call reads it, so the
   * next content goes into a new reply below it. Cleared when the turn ends (a leftover becomes the next turn).
   * 'queued': it waits for a turn of its own.
   */
  steer?: 'waiting' | 'ready' | 'queued'
  /** Files attached to a user message (host paths), shown as chips under its text. */
  files?: string[]
  /** A user message that surely did not go out: no row will come for it. */
  isRefused?: boolean
  /** Turn bookkeeping (live assistant messages only): when it ended and what `message.complete.usage` reported. */
  turn?: TurnInfo
}

export interface TurnInfo {
  endedAt?: number
  tokens?: number
  costUsd?: number
}

export const IMAGE_PATH_PREFIX = 'nisso-path:'
export const MAX_RESULT_CHARS = 20000

let localSeq = 0
const nextLocal = (kind: 'user' | 'asst' | 'line') => `local:${kind}:${++localSeq}`

/** Cap a tool result; objects are measured (and, when too long, stored) as JSON text. */
export function truncateResult(result: unknown): unknown {
  let text: string | null = null
  if (typeof result === 'string') text = result
  else if (result !== null && typeof result === 'object') {
    try {
      text = JSON.stringify(result)
    } catch {
      return result
    }
  }
  if (text === null || text.length <= MAX_RESULT_CHARS) return result
  return `${text.slice(0, MAX_RESULT_CHARS)}…\n${translateLive('chat.truncated', { count: text.length })}`
}

const hasErrorKey = (r: unknown): boolean => r !== null && typeof r === 'object' && !Array.isArray(r) && !!(r as any).error

/** `reasoning_details` may be a string, array or object: collect text fields, else JSON. */
function detailsText(d: unknown): string | null {
  if (d === null || d === undefined || d === '') return null
  if (typeof d === 'string') return d
  const out: string[] = []
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      for (const k of ['text', 'summary', 'content']) if (typeof o[k] === 'string' && o[k]) out.push(o[k] as string)
      for (const k of ['summary', 'content']) if (typeof o[k] === 'object') walk(o[k])
    }
  }
  walk(d)
  if (out.length) return out.join('\n')
  try { return JSON.stringify(d) } catch { return null }
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const v = JSON.parse(raw)
      if (v && typeof v === 'object') return v
    } catch {
      /* fall through */
    }
  }
  return {}
}

const toolPart = (id: string, name: string, args: Record<string, unknown>): ToolPart => ({
  type: 'tool-call', toolCallId: id, toolName: name, args, argsText: JSON.stringify(args)
})

const isNonEmpty = (s: unknown): s is string => typeof s === 'string' && s.length > 0

/**
 * Message content as plain text. The server may send OpenAI-style part arrays (text + images):
 * text parts are joined with "\n", every other part becomes `[image]`; a stray object is ''.
 */
export function contentText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) {
    return v
      .map((x) => {
        if (typeof x === 'string') return x
        const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : null
        if (o && typeof o.text === 'string' && (o.type === undefined || /text/.test(String(o.type)))) return o.text
        return translateLive('chat.imagePlaceholder')
      })
      .join('\n')
  }
  return ''
}

const isImageItem = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && /image/.test(String((x as Record<string, unknown>).type ?? ''))

/** A message-level image item -> an image part (data:/http(s) url, or a local path); null when unusable. */
function imageFromItem(o: Record<string, unknown>): ImagePart | null {
  const iu = o.image_url
  const cand = typeof iu === 'string' ? iu : iu && typeof iu === 'object' ? (iu as Record<string, unknown>).url : (o.url ?? o.image)
  if (typeof cand === 'string' && /^(data:|https?:)/i.test(cand)) return { type: 'image', url: cand }
  const path = o.image_path ?? o.path ?? (typeof cand === 'string' && cand ? cand : undefined)
  return typeof path === 'string' && path ? { type: 'image', path } : null
}

/** Image parts of a message content array (anything else is ignored). */
export function contentImages(v: unknown): ImagePart[] {
  if (!Array.isArray(v)) return []
  const out: ImagePart[] = []
  for (const x of v) if (isImageItem(x)) { const p = imageFromItem(x); if (p) out.push(p) }
  return out
}

/** Text of a content value with the image items left out (they become image parts instead). */
const textWithoutImages = (v: unknown): string => contentText(Array.isArray(v) ? v.filter((x) => !(isImageItem(x) && imageFromItem(x))) : v)

// ---------------------------------------------------------------- user text with attachments

// Not from the middle of a run of newlines (or of spaces, below): each would be tried, and with many that takes minutes.
const CONTEXT_FOOTER = /(?<!\n)\n*--- (?:Context Warnings|Attached Context) ---\n[\s\S]*$/
const FILE_REF = /(^|\s)@file:(?:`([^`]+)`|"([^"]+)"|'([^']+)'|(\S+))/g

/**
 * A user turn as the engine stores it: what was typed, one `@file:<path>` ref per attachment, and the files'
 * expanded text after "--- Attached Context ---". Returns the typed text and the attached paths.
 */
export function splitUserText(raw: string): { text: string; files: string[] } {
  const files: string[] = []
  const text = stripNotes(raw)
    .replace(CONTEXT_FOOTER, '')
    .replace(FILE_REF, (_m, lead: string, a?: string, b?: string, c?: string, d?: string) => {
      const path = a ?? b ?? c ?? d ?? ''
      if (path && !files.includes(path)) files.push(path)
      return lead
    })
    .replace(/(?<![ \t])[ \t]+\n/g, '\n')
    .trim()
  return { text, files }
}

/** The questions of other bots that the engine told the bot of: a quiet line each, not the owner's words. */
const questionLines = (raw: string): string[] =>
  questionNotices(raw).map((q) => translateLive('chat.notice.question', { who: q.who, title: q.title, question: q.question.replace(/\s+/g, ' ').trim() }))

const systemLine = (id: string, text: string, createdAt: number): ChatMessage => ({ id, role: 'system', parts: [{ type: 'text', text }], status: 'complete', createdAt })

/** A staged or attached file's own name (the engine and the app prefix a 12-hex id). */
export const attachmentName = (path: string): string => (path.split(/[\\/]/).pop() ?? path).replace(/^[0-9a-f]{12}-/, '')

// ---------------------------------------------------------------- REST rows

/** A reply whose turn goes on: its last part is a call or thinking, not a closing text. */
function isOpenReply(m: ChatMessage | undefined): m is ChatMessage {
  const last = m?.role === 'assistant' ? m.parts[m.parts.length - 1] : undefined
  return last?.type === 'tool-call' || last?.type === 'reasoning'
}

/** Puts an older page above the newer messages; a turn cut by the page border becomes one message again. */
export function joinPages(older: ChatMessage[], newer: ChatMessage[]): ChatMessage[] {
  const tail = older[older.length - 1]
  const head = newer[0]
  if (!isOpenReply(tail) || head?.role !== 'assistant') return [...older, ...newer]
  const callOf = (id: string) => tail.parts.find((p): p is ToolPart => p.type === 'tool-call' && p.toolCallId === id && p.result === undefined)
  // The call is on the older page, its result became a stand-alone card on the newer one.
  const orphans = new Map<string, ToolPart>()
  for (const p of head.parts) if (p.type === 'tool-call' && callOf(p.toolCallId)) orphans.set(p.toolCallId, p)
  const parts = tail.parts.map((p) => {
    const orphan = p.type === 'tool-call' && p.result === undefined ? orphans.get(p.toolCallId) : undefined
    return orphan ? { ...p, result: orphan.result } : p
  })
  const rest = head.parts.filter((p) => p.type !== 'tool-call' || !orphans.has(p.toolCallId))
  return [...older.slice(0, -1), { ...head, createdAt: tail.createdAt, parts: [...parts, ...rest] }, ...newer.slice(1)]
}

/** A reloaded conversation whose turn still runs: its open reply goes on, or a new empty one (`id`) starts. */
export function resumeTurn(msgs: ChatMessage[], id: string): ChatMessage[] {
  const last = msgs[msgs.length - 1]
  if (isOpenReply(last)) return [...msgs.slice(0, -1), { ...last, status: 'pending' }]
  return [...msgs, { id, role: 'assistant', parts: [], status: 'pending', createdAt: Date.now() }]
}

export function rowsToMessages(rows: StoredRow[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const r of rows) {
    if (r.display_kind === 'hidden') continue
    const createdAt = r.timestamp * 1000
    if (r.role === 'tool') {
      const result = truncateResult(r.content ?? '')
      const target = [...out].reverse().find((m) => m.role === 'assistant')
      let hit: ToolPart | undefined
      if (target && r.tool_call_id) {
        for (let i = target.parts.length - 1; i >= 0; i--) {
          const p = target.parts[i]
          if (p.type === 'tool-call' && p.toolCallId === r.tool_call_id && p.result === undefined) { hit = p; break }
        }
      }
      if (hit) {
        hit.result = result
      } else {
        const p: ToolPart = { ...toolPart(r.tool_call_id ?? `row:${r.id}`, r.tool_name ?? 'tool', {}), result }
        const last = out[out.length - 1]
        if (last && last.role === 'assistant') last.parts.push(p)
        else out.push({ id: `row:${r.id}`, role: 'assistant', parts: [p], status: 'complete', createdAt })
      }
      continue
    }
    const body = r.role === 'user' ? stripProjectParts(r.display_content ?? r.content) : (r.display_content ?? r.content)
    const text = textWithoutImages(body)
    const images = contentImages(body)
    if (r.role !== 'assistant') {
      const asked = r.role === 'user' ? questionLines(text) : []
      out.push(...asked.map((line, i) => systemLine(`row:${r.id}:q${i}`, line, createdAt)))
      const split = r.role === 'user' && typeof text === 'string' ? splitUserText(text) : { text, files: [] as string[] }
      if (asked.length && !split.text && !split.files.length && !images.length) continue
      const parts: Part[] = isNonEmpty(split.text) || (!images.length && !split.files.length) ? [{ type: 'text', text: split.text }] : []
      const m: ChatMessage = { id: `row:${r.id}`, role: r.role === 'user' ? 'user' : 'system', parts: [...parts, ...images], status: 'complete', createdAt }
      if (split.files.length) m.files = split.files
      out.push(m)
      continue
    }
    const parts: Part[] = []
    const reasoning = r.reasoning ?? r.reasoning_content ?? detailsText(r.reasoning_details)
    if (isNonEmpty(reasoning)) parts.push({ type: 'reasoning', text: reasoning })
    if (isNonEmpty(text)) parts.push({ type: 'text', text })
    parts.push(...images)
    let calls: any = r.tool_calls
    if (typeof calls === 'string') {
      try { calls = JSON.parse(calls) } catch { calls = null }
    }
    if (Array.isArray(calls)) {
      for (const c of calls) {
        const fn = c?.function ?? {}
        parts.push(toolPart(String(c?.id ?? `${r.id}:${parts.length}`), String(fn.name ?? c?.name ?? 'tool'), parseArgs(fn.arguments ?? c?.arguments)))
      }
    }
    if (!parts.length) continue
    // One turn, one message: a reply that has not reached its closing text absorbs the next assistant row.
    const last = out[out.length - 1]
    if (isOpenReply(last)) last.parts.push(...parts)
    else out.push({ id: `row:${r.id}`, role: 'assistant', parts, status: 'complete', createdAt })
  }
  return out
}

// -------------------------------------------------------------- live stream

const hasImage = (parts: Part[], im: ImagePart) => parts.some((x) => x.type === 'image' && x.path === im.path && x.url === im.url)
const normalizeWs = (v: string) => v.replace(/\s+/g, ' ').trim()
const partsText = (parts: Part[]) => parts.map((x) => (x.type === 'text' ? x.text : '')).join('')

/** Port of the official desktop's mergeFinalAssistantText. */
function mergeFinalText(parts: Part[], finalText: string): Part[] {
  if (!finalText.trim()) return parts // empty / whitespace-only final is not authoritative
  const ref = normalizeWs(finalText)
  const streamed = normalizeWs(partsText(parts))
  if (streamed && streamed === ref) return parts
  let lastTool = -1
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i].type === 'tool-call') { lastTool = i; break }
  if (lastTool >= 0) {
    const earlier = parts.slice(0, lastTool + 1)
    const earlierText = partsText(earlier)
    const responseText = earlierText && finalText.startsWith(earlierText) ? finalText.slice(earlierText.length) : finalText
    const suffix = parts.slice(lastTool + 1)
    if (earlierText && finalText === earlierText) return [...earlier, ...suffix.filter((x) => x.type !== 'text')]
    return [...earlier, ...mergeFinalText(suffix, responseText)]
  }
  const kept = parts.filter((x) => {
    if (x.type === 'text') return false
    if (x.type !== 'reasoning') return true
    const r = normalizeWs(x.text)
    return !(r && ref.startsWith(r))
  })
  return [...kept, { type: 'text', text: finalText }]
}

export function addUserMessage(msgs: ChatMessage[], text: string, files?: string[]): ChatMessage[] {
  const now = Date.now()
  const user: ChatMessage = { id: nextLocal('user'), role: 'user', parts: text ? [{ type: 'text', text }] : [], status: 'complete', createdAt: now }
  if (files?.length) user.files = [...files]
  else if (!text) user.parts = [{ type: 'text', text }]
  return [
    ...msgs,
    user,
    { id: nextLocal('asst'), role: 'assistant', parts: [], status: 'pending', createdAt: now }
  ]
}

/** A user message sent while a turn runs; its reply comes after the turn takes it (see `ChatMessage.steer`). */
export function addSteerMessage(msgs: ChatMessage[], text: string): ChatMessage[] {
  if (pendingIndex(msgs) < 0) return addUserMessage(msgs, text)
  return [...msgs, { id: nextLocal('user'), role: 'user', parts: [{ type: 'text', text }], status: 'complete', createdAt: Date.now(), steer: 'waiting' }]
}

/** A message that waits behind the running turn and gets a turn of its own: nothing of the running one answers it. */
export function addQueuedMessage(msgs: ChatMessage[], text: string, files?: string[]): ChatMessage[] {
  if (pendingIndex(msgs) < 0) return addUserMessage(msgs, text, files)
  const [user] = addUserMessage([], text, files)
  return [...msgs, { ...user, steer: 'queued' }]
}

/** The owner's message from another window, above the answer that may have begun already. */
export function addSaid(msgs: ChatMessage[], text: string, files?: string[]): ChatMessage[] {
  const last = msgs[msgs.length - 1]
  if (last?.role === 'assistant' && last.status === 'pending' && last.parts.length === 0) return addUserMessage(msgs.slice(0, -1), text, files)
  return pendingIndex(msgs) < 0 ? addUserMessage(msgs, text, files) : addSteerMessage(msgs, text)
}

const STEER_CONTENT = new Set(['message.delta', 'message.interim', 'reasoning.delta', 'reasoning.available', 'tool.start', 'message.complete'])

/** Steer bookkeeping before the reducer: mark delivery, split the reply at a delivered steer, clear at turn end. */
function routeSteer(msgs: ChatMessage[], ev: ChatEvent): ChatMessage[] {
  const pi = pendingIndex(msgs)
  if (pi < 0 || !msgs.some((m, i) => i > pi && m.steer)) return msgs
  // A finished tool batch: the next model call reads the waiting steers.
  if (ev.type === 'tool.complete') return msgs.map((m, i) => (i > pi && m.steer === 'waiting' ? { ...m, steer: 'ready' } : m))
  if (!STEER_CONTENT.has(ev.type) || !msgs.some((m, i) => i > pi && m.steer === 'ready')) return msgs
  // Content after delivery answers the steer: close the reply above it and open a new one below.
  const next = msgs.map((m, i) => {
    if (i === pi) {
      const done: ChatMessage = { ...m, status: 'complete', sealed: false }
      delete done.cursor
      delete done.sealedSegments
      return done
    }
    if (i > pi && m.steer === 'ready') {
      const plain = { ...m }
      delete plain.steer
      return plain
    }
    return m
  })
  return [...next, { id: nextLocal('asst'), role: 'assistant', parts: [], status: 'pending', createdAt: Date.now() }]
}

const clearSteer = (msgs: ChatMessage[]): ChatMessage[] =>
  msgs.some((m) => m.steer)
    ? msgs.map((m) => {
        if (!m.steer) return m
        const plain = { ...m }
        delete plain.steer
        return plain
      })
    : msgs

const pendingIndex = (msgs: ChatMessage[]): number => {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant' && msgs[i].status === 'pending') return i
  return -1
}

/** Apply `fn` to a copy of the pending assistant message (created when missing). */
function withPending(msgs: ChatMessage[], fn: (m: ChatMessage) => ChatMessage): ChatMessage[] {
  const i = pendingIndex(msgs)
  if (i < 0) {
    const m: ChatMessage = { id: nextLocal('asst'), role: 'assistant', parts: [], status: 'pending', createdAt: Date.now() }
    return [...msgs, fn(m)]
  }
  const next = msgs.slice()
  next[i] = fn({ ...msgs[i], parts: msgs[i].parts.slice() })
  return next
}

/** Like `withPending`, but a tool that already has a card is patched in the message holding it. */
function withTool(msgs: ChatMessage[], id: string, fn: (m: ChatMessage) => ChatMessage): ChatMessage[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role !== 'assistant' || !m.parts.some((x) => x.type === 'tool-call' && x.toolCallId === id)) continue
    const next = msgs.slice()
    next[i] = fn({ ...m, parts: m.parts.slice() })
    return next
  }
  return withPending(msgs, fn)
}

function appendText(m: ChatMessage, text: string): ChatMessage {
  const last = m.parts[m.parts.length - 1]
  if (last && last.type === 'text' && !m.sealed) m.parts[m.parts.length - 1] = { type: 'text', text: last.text + text }
  else m.parts.push({ type: 'text', text })
  m.sealed = false
  return m
}

function setReasoning(m: ChatMessage, text: string, mode: 'append' | 'replace'): ChatMessage {
  // Only the thinking since the last call grows; each step of the turn keeps its own.
  let from = m.parts.length
  while (from > 0 && m.parts[from - 1].type !== 'tool-call') from--
  const i = m.parts.findIndex((p, at) => at >= from && p.type === 'reasoning')
  if (i < 0) {
    if (mode === 'replace' && m.parts.some((p) => p.type === 'reasoning' && p.text === text)) return m
    m.parts.splice(from, 0, { type: 'reasoning', text })
    return m
  }
  const cur = (m.parts[i] as { text: string }).text
  let next = cur + text
  if (mode === 'replace') next = text.startsWith(cur) ? text : cur.startsWith(text) ? cur : cur + text
  m.parts[i] = { type: 'reasoning', text: next }
  return m
}

function upsertTool(m: ChatMessage, id: string, patch: (p: ToolPart) => ToolPart, init: () => ToolPart): ChatMessage {
  const i = m.parts.findIndex((p) => p.type === 'tool-call' && p.toolCallId === id)
  if (i >= 0) m.parts[i] = patch(m.parts[i] as ToolPart)
  else m.parts.push(patch(init()))
  return m
}

const stripUndefined = <T extends object>(o: T): T => {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]
  return o
}

/** End time and (when the server reported it, non-zero) token and cost totals of a finished turn. */
function turnFromComplete(p: Record<string, any>): TurnInfo {
  const turn: TurnInfo = { endedAt: Date.now() }
  const u = p.usage
  if (u && typeof u === 'object') {
    const tokens = (Number(u.input) || 0) + (Number(u.output) || 0)
    if (tokens > 0) turn.tokens = tokens
    const cost = Number(u.cost_usd)
    if (cost > 0) turn.costUsd = cost
  }
  return turn
}

export function applyEvent(msgs: ChatMessage[], ev: ChatEvent): ChatMessage[] {
  const out = reduceEvent(routeSteer(msgs, ev), ev)
  return ev.type === 'message.complete' || ev.type === 'error' ? clearSteer(out) : out
}

/** What the engine is about to tell the bot, above the answer to it. */
function addQuestionLines(msgs: ChatMessage[], raw: string): ChatMessage[] {
  const at = pendingIndex(msgs)
  const end = at < 0 ? msgs.length : at
  // The conversation may have been loaded with them already.
  let first = end
  while (first > 0 && msgs[first - 1].role === 'system') first--
  const there = new Set(msgs.slice(first, end).map((m) => partsText(m.parts)))
  const lines = questionLines(raw).filter((line) => !there.has(line))
  return lines.length ? [...msgs.slice(0, end), ...lines.map((line) => systemLine(nextLocal('line'), line, Date.now())), ...msgs.slice(end)] : msgs
}

function reduceEvent(msgs: ChatMessage[], ev: ChatEvent): ChatMessage[] {
  const p = ev.payload ?? {}
  switch (ev.type) {
    case 'status.update':
      return typeof p.text === 'string' ? addQuestionLines(msgs, p.text) : msgs

    case 'message.start':
      return pendingIndex(msgs) >= 0 ? msgs : withPending(msgs, (m) => m)

    case 'message.delta': {
      const text = contentText(p.text)
      if (!isNonEmpty(text)) return msgs
      return withPending(msgs, (m) => {
        let chunk: string = text
        if (typeof p.offset === 'number') {
          const seg = typeof p.segment === 'number' ? p.segment : 0
          const cur = m.cursor && m.cursor.segment === seg ? m.cursor.end : 0
          const end = p.offset + text.length
          if (m.cursor && m.cursor.segment === seg && end <= cur) return m // duplicate
          if (p.offset < cur && m.cursor && m.cursor.segment === seg) chunk = text.slice(cur - p.offset) // partial overlap
          m.cursor = { segment: seg, end }
        }
        return appendText(m, chunk)
      })
    }

    case 'message.interim': {
      // The server streams the commentary through message.delta first, then seals it with
      // message.interim {text, already_streamed, segment} (official desktop: use-message-stream).
      const text = textWithoutImages(p.text)
      const images = contentImages(p.text)
      const seg = typeof p.segment === 'number' ? p.segment : undefined
      const pi = pendingIndex(msgs)
      if (seg !== undefined && pi >= 0 && msgs[pi].sealedSegments?.includes(seg)) return msgs // a re-sent seal
      return withPending(msgs, (m) => {
        if (isNonEmpty(text) && text.trim()) {
          const last = m.parts[m.parts.length - 1]
          const trailing = last && last.type === 'text' && !m.sealed ? last : null
          const ref = normalizeWs(text)
          if (trailing && (p.already_streamed === true || normalizeWs(trailing.text) === ref)) {
            m.parts[m.parts.length - 1] = { type: 'text', text } // the authoritative text
          } else if (!(p.already_streamed === true && normalizeWs(partsText(m.parts)).includes(ref))) {
            m.parts.push({ type: 'text', text })
          }
        }
        for (const im of images) if (!hasImage(m.parts, im)) m.parts.push(im)
        m.sealed = true
        if (seg !== undefined) m.sealedSegments = [...(m.sealedSegments ?? []), seg]
        return m
      })
    }

    case 'reasoning.delta':
      return isNonEmpty(p.text) ? withPending(msgs, (m) => setReasoning(m, p.text, 'append')) : msgs
    case 'reasoning.available':
      return isNonEmpty(p.text) ? withPending(msgs, (m) => setReasoning(m, p.text, 'replace')) : msgs

    case 'tool.start': {
      if (p.tool_id === undefined) return msgs
      const id = String(p.tool_id)
      const args = parseArgs(p.args)
      return withPending(msgs, (m) =>
        upsertTool(
          m, id,
          (t) => stripUndefined({
            ...t, toolName: p.name ?? t.toolName, args, argsText: JSON.stringify(args),
            summary: p.summary ?? p.context ?? t.summary
          }),
          () => toolPart(id, String(p.name ?? 'tool'), args)
        )
      )
    }

    case 'tool.complete': {
      if (p.tool_id === undefined) return msgs
      const id = String(p.tool_id)
      const raw = p.result ?? p.result_text
      return withTool(msgs, id, (m) =>
        upsertTool(
          m, id,
          (t) => stripUndefined({
            ...t,
            toolName: p.name ?? t.toolName,
            result: truncateResult(raw),
            isError: p.is_error === true || hasErrorKey(raw) ? true : t.isError,
            summary: p.summary ?? p.context ?? t.summary,
            durationS: typeof p.duration_s === 'number' ? p.duration_s : t.durationS,
            imagePath: p.image_path ?? t.imagePath
          }),
          () => toolPart(id, String(p.name ?? 'tool'), parseArgs(p.args))
        )
      )
    }

    case 'message.complete':
      return withPending(msgs, (m) => {
        const text = textWithoutImages(p.text)
        const images = contentImages(p.text)
        if (isNonEmpty(p.reasoning) && !m.parts.some((x) => x.type === 'reasoning')) m.parts.unshift({ type: 'reasoning', text: p.reasoning })
        m.parts = mergeFinalText(m.parts, text)
        for (const im of images) if (!hasImage(m.parts, im)) m.parts.push(im)
        m.status = p.status === 'error' ? 'error' : 'complete'
        m.turn = turnFromComplete(p)
        m.sealed = false
        delete m.cursor
        delete m.sealedSegments
        return m
      })

    case 'error': {
      const i = pendingIndex(msgs)
      if (i < 0) return msgs
      const next = msgs.slice()
      next[i] = { ...msgs[i], status: 'error', turn: { ...msgs[i].turn, endedAt: Date.now() } }
      return next
    }

    default:
      return msgs // resync / readonly / session.title / tool.progress / ...: not message state
  }
}

// ------------------------------------------------------------ assistant-ui

export function toThreadMessageLike(m: ChatMessage): ThreadMessageLike {
  // A whitespace-only text part shows nothing but would split adjacent tool calls into separate groups.
  const parts = m.role === 'assistant' ? m.parts.filter((p) => p.type !== 'text' || p.text.trim() !== '') : m.parts
  const content = parts.map((p) => {
    // assistant-ui's image part carries one `image` string; a local path is tagged so ChatView can tell it apart.
    if (p.type === 'image') return { type: 'image' as const, image: p.url ?? `${IMAGE_PATH_PREFIX}${p.path ?? ''}` }
    if (p.type !== 'tool-call') return p
    const artifact = stripUndefined({ summary: p.summary, durationS: p.durationS, imagePath: p.imagePath })
    return stripUndefined({
      type: 'tool-call' as const,
      toolCallId: p.toolCallId,
      toolName: p.toolName,
      args: p.args as any,
      argsText: p.argsText,
      result: p.result,
      isError: p.isError,
      artifact: Object.keys(artifact).length ? artifact : undefined
    })
  })
  const base = {
    id: m.id, role: m.role, content, createdAt: m.createdAt ? new Date(m.createdAt) : undefined,
    metadata: m.files?.length || m.turn ? { custom: stripUndefined({ files: m.files?.length ? m.files : undefined, turn: m.turn }) } : undefined
  }
  if (m.role !== 'assistant') return stripUndefined(base) as ThreadMessageLike
  const status =
    m.status === 'pending' ? ({ type: 'running' } as const)
    : m.status === 'error' ? ({ type: 'incomplete', reason: 'error' } as const)
    : ({ type: 'complete', reason: 'stop' } as const)
  return stripUndefined({ ...base, status }) as ThreadMessageLike
}
