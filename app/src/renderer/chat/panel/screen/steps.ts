import type { ServerRequest } from '../../../../shared/chat'
import type { ScreenStep } from '../../../../shared/screen'
import type { ChatMessage, ToolPart } from '../../model'
import { translateLive as tr } from '../../../../shared/i18n/errors'

export const SCREEN_TOOL = 'computer_use'

/** The actions that only look (no approval, nothing changes on the Mac). */
const READ_ONLY = new Set(['capture', 'wait', 'list_apps', 'list_windows'])
export const isReadOnlyAction = (a: string): boolean => READ_ONLY.has(a)

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const clip = (s: string, n = 40): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** "element #12" or "(340, 220)": where a click lands (the engine tool targets by SOM index or by coordinate). */
function targetOf(args: Record<string, unknown>): string | undefined {
  if (typeof args.element === 'number') return tr('screen.step.element', { n: args.element })
  const c = args.coordinate
  if (Array.isArray(c) && c.length === 2 && typeof c[0] === 'number') return `(${c[0]}, ${c[1]})`
  return undefined
}

type Tense = 'done' | 'now' | 'ask' | 'noun'

interface Phrase {
  done: string
  now: string
  /** "The engine would …": the approval title. */
  ask: string
  /** The bare name of the action (the log's row while it waits, the "Always" sub-line). */
  noun: string
  detail?: string
}

const PHRASE_KEYS: Record<string, Record<keyof Omit<Phrase, 'detail'>, string>> = {
  click: { done: 'screen.step.click.done', now: 'screen.step.click.now', ask: 'screen.step.click.ask', noun: 'screen.step.click.noun' },
  double_click: { done: 'screen.step.doubleClick.done', now: 'screen.step.doubleClick.now', ask: 'screen.step.doubleClick.ask', noun: 'screen.step.doubleClick.noun' },
  right_click: { done: 'screen.step.rightClick.done', now: 'screen.step.rightClick.now', ask: 'screen.step.rightClick.ask', noun: 'screen.step.rightClick.noun' },
  middle_click: { done: 'screen.step.middleClick.done', now: 'screen.step.middleClick.now', ask: 'screen.step.middleClick.ask', noun: 'screen.step.middleClick.noun' },
  drag: { done: 'screen.step.drag.done', now: 'screen.step.drag.now', ask: 'screen.step.drag.ask', noun: 'screen.step.drag.noun' },
  scroll: { done: 'screen.step.scroll.done', now: 'screen.step.scroll.now', ask: 'screen.step.scroll.ask', noun: 'screen.step.scroll.noun' },
  type: { done: 'screen.step.type.done', now: 'screen.step.type.now', ask: 'screen.step.type.ask', noun: 'screen.step.type.noun' },
  key: { done: 'screen.step.key.done', now: 'screen.step.key.now', ask: 'screen.step.key.ask', noun: 'screen.step.key.noun' },
  set_value: { done: 'screen.step.setValue.done', now: 'screen.step.setValue.now', ask: 'screen.step.setValue.ask', noun: 'screen.step.setValue.noun' },
  focus_app: { done: 'screen.step.focusApp.done', now: 'screen.step.focusApp.now', ask: 'screen.step.focusApp.ask', noun: 'screen.step.focusApp.noun' },
  capture: { done: 'screen.step.capture.done', now: 'screen.step.capture.now', ask: 'screen.step.capture.ask', noun: 'screen.step.capture.noun' },
  wait: { done: 'screen.step.wait.done', now: 'screen.step.wait.now', ask: 'screen.step.wait.ask', noun: 'screen.step.wait.noun' },
  list_apps: { done: 'screen.step.listApps.done', now: 'screen.step.listApps.now', ask: 'screen.step.listApps.ask', noun: 'screen.step.listApps.noun' },
  list_windows: { done: 'screen.step.listWindows.done', now: 'screen.step.listWindows.now', ask: 'screen.step.listWindows.ask', noun: 'screen.step.listWindows.noun' }
}

function detailOf(action: string, args: Record<string, unknown>): string | undefined {
  switch (action) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'middle_click':
      return targetOf(args)
    case 'scroll':
      return args.direction === 'up' ? tr('screen.step.up') : args.direction === 'down' ? tr('screen.step.down') : str(args.direction)
    case 'type': {
      const t = str(args.text)
      return t ? clip(t) : undefined
    }
    case 'key':
      return str(args.keys)
    case 'set_value':
      return args.value === undefined || args.value === null ? undefined : clip(String(args.value))
    case 'focus_app':
    case 'capture':
      return str(args.app)
    default:
      return undefined
  }
}

function phrase(action: string, args: Record<string, unknown>): Phrase {
  if (!Object.hasOwn(PHRASE_KEYS, action)) return { done: action, now: action, ask: action, noun: action }
  const k = PHRASE_KEYS[action]
  return { done: tr(k.done), now: tr(k.now), ask: tr(k.ask), noun: tr(k.noun), detail: detailOf(action, args) }
}

/** One log row's text: "Typed: Width 1080" (done), "Typing: …" (running), "Type: …" (waiting for approval). */
export function describeStep(action: string, args: Record<string, unknown>, tense: Tense): string {
  const p = phrase(action, args)
  const head = tense === 'done' ? p.done : tense === 'now' ? p.now : tense === 'ask' ? p.ask : p.noun
  const cap = head.charAt(0).toUpperCase() + head.slice(1)
  return p.detail ? `${cap}: ${p.detail}` : cap
}

/** "the bot would click: item #12". */
export function approvalTitle(action: string, args: Record<string, unknown>): string {
  const p = phrase(action, args)
  return `${tr('screen.approvalTitle', { ask: p.ask })}${p.detail ? `: ${p.detail}` : ''}`
}

/** The action's name for "In every app: <action>, in the background". */
export const actionNoun = (action: string): string => phrase(action, {}).noun

function parseResult(r: unknown): Record<string, unknown> | null {
  if (r && typeof r === 'object' && !Array.isArray(r)) return r as Record<string, unknown>
  if (typeof r !== 'string') return null
  try {
    const v: unknown = JSON.parse(r)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The screenshot a `computer_use` call produced: the stream's `image_path`, or one in the result (also in capped text). */
export function toolImagePath(t: ToolPart): string | undefined {
  if (t.imagePath) return t.imagePath
  const o = parseResult(t.result)
  for (const k of ['image_path', 'screenshot_path']) {
    const v = o?.[k]
    if (typeof v === 'string' && v) return v
  }
  if (typeof t.result === 'string') {
    const m = t.result.match(/"(?:image_path|screenshot_path)"\s*:\s*"([^"]+)"/)
    if (m) return m[1]
  }
  return undefined
}

function failed(t: ToolPart): boolean {
  if (t.isError) return true
  const o = parseResult(t.result)
  return !!(o && (o.error || o.ok === false))
}

export interface StepOptions {
  /** An approval of this conversation is open: the last running step is the one waiting for it. */
  waiting?: boolean
}

/** The conversation's `computer_use` calls, oldest first, as the Screen tab's step log. */
export function screenSteps(messages: ChatMessage[], opts: StepOptions = {}): ScreenStep[] {
  const out: ScreenStep[] = []
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    for (const part of m.parts) {
      if (part.type !== 'tool-call' || part.toolName !== SCREEN_TOOL) continue
      const action = str(part.args.action) ?? 'capture'
      const hasResult = part.result !== undefined
      const state: ScreenStep['state'] = failed(part) ? 'error' : hasResult ? 'done' : m.status === 'pending' ? 'running' : 'error'
      const step: ScreenStep = {
        toolCallId: part.toolCallId,
        action,
        summary: describeStep(action, part.args, state === 'done' ? 'done' : 'now'),
        state,
        at: m.createdAt ?? 0
      }
      const img = toolImagePath(part)
      if (img) step.imagePath = img
      if (state === 'done' && !isReadOnlyAction(action)) step.approval = 'granted'
      out.push(step)
    }
  }
  if (opts.waiting) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].state !== 'running') continue
      const part = findPart(messages, out[i].toolCallId)
      out[i] = { ...out[i], state: 'waiting', summary: describeStep(out[i].action, part?.args ?? {}, 'noun') }
      break
    }
  }
  return out
}

function findPart(messages: ChatMessage[], id: string): ToolPart | undefined {
  for (const m of messages) for (const p of m.parts) if (p.type === 'tool-call' && p.toolCallId === id) return p
  return undefined
}

/** The args of a step (for the approval card, which describes the call that waits). */
export function stepArgs(messages: ChatMessage[], toolCallId: string): Record<string, unknown> {
  return findPart(messages, toolCallId)?.args ?? {}
}

/** The newest step that carries an image, or null. */
export function lastShot(steps: ScreenStep[]): ScreenStep | null {
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].imagePath) return steps[i]
  return null
}

/** "only looked" / "approved" / "always allowed" / "needs you": the note on the right of a row. */
export function stepNote(s: ScreenStep, answered?: 'once' | 'session' | 'always'): string {
  if (s.state === 'waiting') return tr('screen.note.waiting')
  if (s.state === 'error') return tr('screen.note.failed')
  if (s.state !== 'done' && s.state !== 'running') return ''
  if (isReadOnlyAction(s.action)) return tr('screen.note.lookedOnly')
  if (answered === 'always') return tr('screen.note.always')
  if (answered === 'session') return tr('screen.note.session')
  return s.approval ? tr('screen.note.approved') : ''
}

export interface ComputerApproval {
  request: ServerRequest
  /** `cua:<action>:<mode>` action, when the description names it. */
  action: string
  foreground: boolean
  /** The tool's own one-line summary (English), without the "computer_use: " prefix. */
  summary: string
}

/** The `computer_use` approvals among a conversation's pending requests (the same ServerRequests the chat card shows). */
export function computerApprovals(pending: ServerRequest[]): ComputerApproval[] {
  const out: ComputerApproval[] = []
  for (const r of pending) {
    if (r.method !== 'approval') continue
    const p = r.params ?? {}
    if (p.asked) continue // a guest's: only its card shows all of it
    const cmd = typeof p.command === 'string' ? p.command : ''
    const desc = typeof p.description === 'string' ? p.description : ''
    const isCu = p.tool_name === SCREEN_TOOL || /^computer_use\b/.test(cmd) || /^Allow computer_use to perform\b/.test(desc)
    if (!isCu) continue
    const action = desc.match(/perform `([a-z_]+)`/)?.[1] ?? cmd.replace(/^computer_use:\s*/, '').split(/\s/)[0] ?? ''
    out.push({ request: r, action, foreground: /FOREGROUND|bring_to_front/i.test(cmd + desc), summary: cmd.replace(/^computer_use:\s*/, '') })
  }
  return out
}

/** The bot's own plan: the `pending` items of its newest `todo` list (the log's ○ "upcoming" rows). Never guessed. */
export function plannedSteps(messages: ChatMessage[]): string[] {
  let list: unknown
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type !== 'tool-call' || p.toolName !== 'todo') continue
      const r = parseResult(p.result)
      const todos = Array.isArray(r?.todos) ? r.todos : Array.isArray(p.args.todos) ? p.args.todos : undefined
      if (todos) list = todos
    }
  }
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const t of list) {
    if (!t || typeof t !== 'object') continue
    const o = t as Record<string, unknown>
    if (o.status === 'pending' && typeof o.content === 'string' && o.content.trim()) out.push(o.content.trim())
  }
  return out
}
