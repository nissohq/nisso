import type { ChatEvent, OpenedSession, ServerRequest, StoredRow } from '../../shared/chat'
import { stripNotes, stripProjectParts } from '../../shared/projects'
import { questionNotices } from '../../shared/question-note'
import type { GuestQuestion } from '../../shared/sharing-protocol'

// What of the engine's own data a guest gets: only what the chat of their Nisso shows.

type Fields = Record<string, unknown>

const fieldsOf = (v: unknown): Fields => (v !== null && typeof v === 'object' ? (v as Fields) : {})
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function pick(v: unknown, names: string[]): Fields {
  const o = fieldsOf(v)
  return Object.fromEntries(names.flatMap((n) => (o[n] === undefined || o[n] === null ? [] : [[n, o[n]]])))
}

/** A message's text, as StoredRow has it. Of one with parts, all that is text: a picture names a file of the host's. */
function contentOf(v: unknown): string | null {
  if (!Array.isArray(v)) return str(v)
  return v.flatMap((x) => str(x) ?? str(fieldsOf(x).text) ?? []).join('\n')
}

function callsOf(v: unknown): unknown {
  let calls = v
  if (typeof calls === 'string') {
    try {
      calls = JSON.parse(calls)
    } catch {
      calls = null
    }
  }
  if (!Array.isArray(calls)) return null
  return calls.map((c) => {
    const { id, name, arguments: args, function: f } = fieldsOf(c)
    const fn = fieldsOf(f)
    return { id, function: { name: fn.name ?? name, arguments: fn.arguments ?? args } }
  })
}

export function rowForGuest(r: StoredRow): StoredRow {
  const { id, timestamp } = r
  const body = r.display_content ?? r.content
  const raw = contentOf(r.role === 'user' ? stripProjectParts(body) : body)
  const content = r.role === 'user' && raw !== null ? stripNotes(raw) : raw
  // What the engine told the bot about another bot's question is no message of the guest's.
  const onlyNotices = r.role === 'user' && !content?.trim() && questionNotices(raw ?? '').length > 0
  const shown = ['user', 'assistant', 'tool'].includes(r.role) && r.display_kind !== 'hidden' && !onlyNotices
  // An empty one in place of what is not shown: the guest asks for older rows by how many it has.
  if (!shown) return { id, role: 'user', content: '', display_kind: 'hidden', tool_calls: null, tool_name: null, tool_call_id: null, timestamp }
  return {
    id,
    role: r.role,
    content,
    tool_calls: callsOf(r.tool_calls),
    tool_name: str(r.tool_name),
    tool_call_id: str(r.tool_call_id),
    reasoning: str(r.reasoning) ?? str(r.reasoning_content),
    timestamp
  }
}

/** Of each event in GUEST_EVENTS; `request.cancel` comes from elsewhere. */
const PAYLOADS: Record<string, (p: Fields) => Fields> = {
  // The turn's id: the guest's app tells a message's turn from one the engine began by itself (announced without one).
  'message.start': (p) => (typeof p.turn_id === 'string' && p.turn_id !== '' && p.turn_id.length <= 200 ? { turn_id: p.turn_id } : {}),
  'message.delta': (p) => ({ ...pick(p, ['offset', 'segment']), text: contentOf(p.text) }),
  'message.interim': (p) => ({ ...pick(p, ['already_streamed', 'segment']), text: contentOf(p.text) }),
  // The text of one that failed is the engine's error message.
  'message.complete': (p) => ({ ...pick(p, ['reasoning', 'status']), text: p.status === 'error' ? '' : contentOf(p.text) }),
  'reasoning.delta': (p) => pick(p, ['text']),
  'reasoning.available': (p) => pick(p, ['text']),
  'tool.start': (p) => pick(p, ['tool_id', 'name', 'args', 'context', 'summary']),
  'tool.complete': (p) => pick(p, ['tool_id', 'name', 'args', 'context', 'summary', 'result', 'result_text', 'is_error', 'duration_s']),
  error: () => ({ message: 'failed' }),
  'session.title': (p) => ({ title: stripNotes(str(p.title) ?? '', true) }),
  resync: () => ({}),
  readonly: () => ({ readOnly: 'elsewhere' }),
  forwarded: () => ({})
}

/** Null when the guest gets nothing of it. */
export function eventForGuest(e: ChatEvent): { type: string; payload: unknown; seq?: number } | null {
  const payload = Object.hasOwn(PAYLOADS, e.type) ? PAYLOADS[e.type](fieldsOf(e.payload)) : null
  return payload && { type: e.type, payload, ...(typeof e.seq === 'number' ? { seq: e.seq } : {}) }
}

export function questionForGuest(r: ServerRequest): GuestQuestion {
  const raw: unknown[] = Array.isArray(r.params?.questions) ? r.params.questions : r.params?.question ? [r.params] : []
  const questions = raw.map((q, i) => {
    const { qid, id, question, choices } = fieldsOf(q)
    return { qid: String(qid ?? id ?? `q${i + 1}`), question: String(question ?? ''), choices: Array.isArray(choices) ? choices.map(String) : [] }
  })
  return { id: r.id, params: { questions } }
}

/** Only answers to questions that were asked; without any it was skipped. */
export function answerFromGuest(answer: unknown, q: GuestQuestion): object {
  const given = fieldsOf(fieldsOf(answer).answers)
  const asked = (q.params as { questions: { qid: string }[] }).questions.map((x) => x.qid)
  const answers = asked.flatMap((qid) => (Object.hasOwn(given, qid) && typeof given[qid] === 'string' ? [[qid, given[qid]]] : []))
  return answers.length > 0 ? { answers: Object.fromEntries(answers), outcome: 'submitted' } : {}
}

export const questionsOf = (o: OpenedSession): ServerRequest[] => o.pending.filter((r) => r.method === 'clarify')
