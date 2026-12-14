/** The helper's file of conversations: its lines, and the cutting of a conversation that is over the engine's limits. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { setImmediate as breathe } from 'node:timers/promises'
import { SESSION_ID } from '../../shared/chat'

const MB = 1024 * 1024
/** What the engine takes as one conversation: the whole of it as JSON in UTF-8, with room for a numbered title. */
const WHOLE = { messages: 10_000, bytes: 5 * MB - 1024 }
const PART = { messages: 9_000, bytes: 4.5 * MB }

export type Message = Record<string, unknown>
export interface Session extends Record<string, unknown> {
  id: string
  messages: Message[]
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** Not with a schema, which would copy every message. */
export const isSession = (v: unknown): v is Session => isRecord(v) && typeof v.id === 'string' && v.id !== '' && Array.isArray(v.messages) && v.messages.every(isRecord)

/** An id made from another one, so it is the same in every run. */
export const hashedId = (id: string): string => `import-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`
/** The id itself when the app can open it; dots alone would be a path in an address. */
export const safeId = (id: string): string => (SESSION_ID.test(id) && /[^.]/.test(id) ? id : hashedId(id))

/** As the engine counts. */
const sizeOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))

const COUNTERS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'api_call_count', 'estimated_cost_usd', 'actual_cost_usd']

export interface Part {
  session: Session
  bytes: number
}

/** The conversation, or its parts when it is over a limit, linked as the engine links one that it compressed. `dropped`:
 * messages that are over the limit alone. No parts: nothing is left to send. */
export async function split(session: Session): Promise<{ parts: Part[]; dropped: number }> {
  const whole = sizeOf(session)
  if (whole <= WHOLE.bytes && session.messages.length <= WHOLE.messages) return { parts: [{ session, bytes: whole }], dropped: 0 }

  const head = sizeOf({ ...session, messages: [] })
  const groups: Message[][] = []
  let dropped = 0
  let group: Message[] = []
  let sizes: number[] = []
  let bytes = head
  /** Where the last user message of the group is, when that is not its first. */
  let turn = 0
  const cut = (at: number) => {
    groups.push(group.slice(0, at))
    group = group.slice(at)
    sizes = sizes.slice(at)
    bytes = sizes.reduce((a, b) => a + b, head)
    turn = 0
  }
  let sinceBreath = 0
  for (const m of session.messages) {
    const size = sizeOf(m) + 1
    if ((sinceBreath += size) > MB) sinceBreath = (await breathe(), 0)
    if (head + size > WHOLE.bytes) {
      dropped++
      continue
    }
    const isTurn = m.role === 'user'
    while (group.length && (bytes + size > PART.bytes || group.length >= PART.messages)) cut(isTurn || !turn ? group.length : turn)
    if (isTurn) turn = group.length
    group.push(m)
    sizes.push(size)
    bytes += size
  }
  if (group.length) groups.push(group)

  let parent = session.parent_session_id
  let ended: unknown = null
  const parts = groups.map((messages, i) => {
    const part: Session = { ...session, messages, parent_session_id: parent }
    const times = messages.map((m) => m.timestamp).filter((t) => typeof t === 'number')
    // A part that starts before the one before it ended would not count as its continuation.
    if (i > 0) part.started_at = typeof ended === 'number' ? Math.max(ended, times[0] ?? ended) : ended
    if (i < groups.length - 1) {
      ended = times.at(-1) ?? part.started_at
      if (typeof ended === 'number' && typeof part.started_at === 'number') ended = Math.max(ended, part.started_at)
      Object.assign(part, { id: safeId(`${session.id}-p${i + 1}`), title: null, end_reason: 'compression', ended_at: ended })
      for (const name of COUNTERS) part[name] = 0
    }
    parent = part.id
    return { session: part, bytes: sizeOf(part) }
  })
  return { parts, dropped }
}

// --- the file

export interface FileLine {
  start: number
  end: number
  data: Buffer
}

/** One line at a time, without blank ones. Not `readline`: it also cuts at U+2028, and knows no positions. */
export async function* lines(file: string, from: number): AsyncGenerator<FileLine> {
  let start = from
  let pieces: Buffer[] = []
  const take = (): FileLine => {
    const data = Buffer.concat(pieces)
    pieces = []
    const line = { start, end: start + data.length + 1, data }
    start = line.end
    return line
  }
  for await (const chunk of fs.createReadStream(file, { start: from, highWaterMark: MB }) as AsyncIterable<Buffer>) {
    let begin = 0
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, begin)) {
      pieces.push(chunk.subarray(begin, end))
      begin = end + 1
      const line = take()
      if (line.data.length) yield line
    }
    if (begin < chunk.length) pieces.push(chunk.subarray(begin))
  }
  if (pieces.length) yield take()
}

/** The line that starts there. */
export async function lineAt(file: string, start: number): Promise<FileLine> {
  for await (const line of lines(file, start)) return line
  throw new Error('no line')
}

/** Null for what is no JSON, and for text longer than a string can be. */
export function jsonOf(text: Buffer | string): unknown {
  try {
    return JSON.parse(text.toString())
  } catch {
    return null
  }
}
