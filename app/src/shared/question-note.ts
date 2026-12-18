// What goes with the owner's messages about a bot's open question, so that the bot knows which one it is: a note after
// each, and in a conversation that starts with one the background before it. The engine marks in the same way what it
// tells a bot about another bot's question (`question_text` in engine/board/nisso_board.py).

import type { InboxItem } from './inbox'

export interface QuestionRef {
  question: string
  why?: string
  taskId?: string
  board?: string
  askId?: string
}

export interface QuestionNotice {
  /** The bot that asks. */
  who: string
  /** Of the task that it asks about. */
  title: string
  question: string
}

const OPEN = '<nisso-question>'
const TAGS = /<(\/?)nisso-question>/g
const SAYS = ' writes about this open question: '
const RULE = 'This may be a question back and not a decision: answer it, and do not move the task.'
const STARTS = ' writes to you about an open question. This part is from the app; their own words come after it.'
const ANSWERS = ' answers your question '
const ANSWER_RULE = 'Their answer is the text before this note.'
const MAX_QUESTION = 2000
// Shorter than this it could be the owner's own "<nisso-" text.
const MIN_CUT = '<nisso-'.length

// An invisible character takes the meaning of the tag from one that the owner typed or the question holds: the only real
// note of a message is the app's. Taken out again when the owner's text is shown.
const JOINER = '⁠'
const defused = (s: string): string => s.replace(/<(?=\/?nisso-question)/gi, `<${JOINER}`)
const restored = (s: string): string => s.replace(/<⁠(?=\/?nisso-question)/gi, '<')

/** For a text of the app that quotes others and has no note of its own. Shown as it was (`stripQuestionNote`). */
export const withoutQuestionTags = defused

/** The open question that the card of `item` shows (an item that `isQuestion`). */
export function questionOf(item: InboxItem): QuestionRef {
  const { ask } = item
  if (ask) return { question: ask.question, why: ask.why, taskId: ask.taskId, board: ask.board, askId: ask.askId }
  return { question: item.summary || item.title, taskId: item.taskId, board: item.board }
}

/** What `record_owner_answer` is called with. The ask_id alone when there is one: a newer question of the task has another. */
const callIds = (q: QuestionRef): string => (q.askId ? `ask_id "${q.askId}"` : `task_id "${q.taskId}", board "${q.board}"`)

/** Which question it is, its task included. */
const ids = (q: QuestionRef): string => callIds(q) + (q.askId && q.taskId ? `; about task ${q.taskId} on board ${q.board}` : '')

/** The question as it is quoted to a bot. */
export function quotedQuestion(q: QuestionRef): string {
  const text = q.question.length > MAX_QUESTION ? `${q.question.slice(0, MAX_QUESTION)}…` : q.question
  return defused(`"${text}" (${ids(q)}).${q.why ? ` Why it was asked: "${q.why}".` : ''}`)
}

/** What a bot does with the owner's words about an open question. */
export const questionRule = (q: QuestionRef): string =>
  `${RULE} Once the decision is clear, say in one sentence what you understood, then call record_owner_answer with ${callIds(q)} and decision "<what they decided>".`

/** `owner`: the owner's name. Hidden again when the conversation is shown (`stripQuestionNote`). */
export function withQuestionNote(text: string, q: QuestionRef, owner: string): string {
  const note = `${OPEN}\n${defused(owner)}${SAYS}${quotedQuestion(q)} ${questionRule(q)}\n</nisso-question>`
  return text ? `${defused(text)}\n\n${note}` : note
}

/** An answer chosen on the card, for the conversation that asked. `rest`: what else the bot is told. Hidden like the note. */
export function withAnswerNote(text: string, q: { question: string; askId: string }, owner: string, rest: string): string {
  return `${defused(text)}\n\n${OPEN}\n${defused(`${owner}${ANSWERS}"${q.question}" (${q.askId}). ${ANSWER_RULE}\n\n${rest}`)}\n</nisso-question>`
}

/**
 * The first message of a conversation that the owner starts about a question: `seed` is what the bot has to know. Hidden
 * like the note. It comes first, so a preview that was cut in it is empty.
 */
export function withQuestionSeed(text: string, seed: string, owner: string): string {
  const hidden = `${OPEN}\n${defused(owner)}${STARTS}\n\n${defused(seed)}\n</nisso-question>`
  return text ? `${hidden}\n\n${defused(text)}` : hidden
}

const isNote = (body: string): boolean => (body.includes(SAYS) && body.includes(RULE)) || (body.includes(ANSWERS) && body.includes(ANSWER_RULE))

// What the engine tells the bot that gave a task. The question is all up to the last such line: it may hold the same words.
const NOTICE = /^\n⏸ @([^\n]*) has a question about the task you gave it, and waits for your answer\.\nTask \S+ on board [^:\n]*: ([^\n]*)\nQuestion: ([\s\S]*)\n\nYou gave this task, so answer it yourself if you can: /
const NOTICE_END = 'under "Decided without you".'
/** The engine's words in such a notice, without the values between them. */
export const NOTICE_WORDS: readonly string[] = [
  ' has a question about the task you gave it, and waits for your answer.',
  'You gave this task, so answer it yourself if you can: from this conversation, the project or your memory, or by a decision that is easy to undo. Do not invent facts.',
  'Always pass it on to the owner if it costs money, sends or publishes something, deletes something or is hard to undo, or differs from what the owner asked for: call ask_owner with task_id "',
  '", then go on with other work. Their answer reaches the task by itself.',
  'To answer it yourself, run both commands:',
  'hermes kanban --board ',
  "'<your answer, and that it is your decision and not that of the owner>'",
  `The text cannot contain a single quote. In your final report to the owner, list what you settled ${NOTICE_END}`
]

function noticeIn(body: string): QuestionNotice | null {
  const m = body.trimEnd().endsWith(NOTICE_END) ? NOTICE.exec(body) : null
  return m && { who: restored(m[1]), title: restored(m[2]), question: restored(m[3]) }
}

/** The same in a preview, whose new lines are spaces. */
const isFlatNotice = (body: string): boolean => body.includes(NOTICE_WORDS[0]) && body.trimEnd().endsWith(NOTICE_END)

// The engine's search puts >>> and <<< around what it found, also inside a tag.
const MARKED_TAG = /<(\/?)(?:>>>)?nisso(?:<<<)?-(?:>>>)?question(?:<<<)?>/g
const WORDS = NOTICE_WORDS.join('\n')
// This many letters in a row are the engine's, not a chance: before the tag that ends a notice, at an edge where the text was
// cut, and anywhere. People use short pieces of the same words ("from this conversation").
const PIECE = 20
const EDGE = 24
const LONG = 40
// From the engine's words to the value after them: a task in a notice.
const TASK_LINE = /answer\. Task \S+ on board /
const CUT_START = /^(?:…|\.\.\.)/
const CUT_END = /(?:…|\.\.\.)$/

/** The pieces of `s`, of PIECE letters at least, that are the engine's words: where each begins and ends. */
function noticeWords(s: string): [number, number][] {
  const found: [number, number][] = []
  for (let i = 0; i + PIECE <= s.length; i++) {
    let end = i + PIECE
    if (!WORDS.includes(s.slice(i, end))) continue
    while (end < s.length && WORDS.includes(s.slice(i, end + 1))) end++
    found.push([i, end])
    i = end - 1
  }
  return found
}

/**
 * Where a search result goes on after a notice that it begins in the middle of; 0 when it does not. Only one that was cut
 * at its start can: a title and a preview begin where the message does.
 */
function afterPartOfNotice(text: string): number {
  if (!CUT_START.test(text)) return 0
  const tag = text.search(TAGS)
  const piece = text.slice(0, tag < 0 ? undefined : tag).replace(CUT_START, '').replace(CUT_END, '').replace(/>>>|<<</g, '').replace(/\s+/g, ' ').trim()
  const words = noticeWords(piece)
  if (tag >= 0) {
    // A notice ends before anything else opens.
    return text.startsWith('</', tag) && (words.length || NOTICE_END.endsWith(piece)) ? tag + '</nisso-question>'.length : 0
  }
  // It ends with its tag, so a text that goes on to the end of its message without one is none.
  if (!CUT_END.test(text)) return 0
  const isInside = words.some(([from, end]) => end - from >= (from === 0 || end === piece.length ? EDGE : LONG))
  return isInside || TASK_LINE.test(piece) ? text.length : 0
}

/**
 * The text without the notes, the seed and the engine's notices; and those notices. There are more notes when the engine
 * joined messages that waited for the same turn, and attached files may follow one. Anything that only looks like a note
 * stays. `cut`: as a preview has it, with spaces for new lines, and maybe cut off in the note; a search result may also
 * begin in a notice.
 */
function read(raw: string, cut: boolean): { text: string; notices: QuestionNotice[] } {
  const text = cut ? raw.replace(MARKED_TAG, '<$1nisso-question>') : raw
  const boundary = cut ? /(^|\s)$/ : /(^|\n\n)$/
  const notices: QuestionNotice[] = []
  let out = ''
  let from = cut ? afterPartOfNotice(text) : 0
  let open = -1
  const drop = (start: number, end: number): void => {
    out += restored(cut ? text.slice(from, start).trimEnd() : text.slice(from, start))
    if (!cut && out.endsWith('\n\n')) out = out.slice(0, -2)
    from = end
  }
  // Dots alone: the preview was cut right here.
  const skipGap = (): void => {
    from += (cut ? /^\s*(?:(?:…|\.\.\.)$)?/ : /^\n{0,2}/).exec(text.slice(from))![0].length
  }
  if (from > 0) skipGap()
  const fits = (at: number): boolean => boundary.test(text.slice(Math.max(from, at - 2), at))
  /** One new line stands between the engine's notices, an empty line next to the owner's words: the wider gap stays. */
  const dropNotice = (start: number, end: number): void => {
    out += restored(text.slice(from, start))
    const before = /\n{0,2}$/.exec(out.slice(-2))![0]
    const after = /^\n{0,2}/.exec(text.slice(end, end + 2))![0]
    out = out.slice(0, out.length - before.length)
    from = end + after.length
    if (out && from < text.length) out += before.length > after.length ? before : after
    if (!out) skipGap()
  }
  for (const m of text.matchAll(TAGS)) {
    if (m.index < from) continue
    if (!m[1]) {
      open = m.index
      continue
    }
    const end = m.index + m[0].length
    const body = open < 0 ? '' : text.slice(open + OPEN.length, m.index)
    const ownLine = open >= 0 && (open === from || text[open - 1] === '\n') && (end === text.length || text[end] === '\n')
    // First, as a bot's question may quote what makes a note.
    const notice = !cut && ownLine ? noticeIn(body) : null
    if (notice) {
      notices.push(notice)
      dropNotice(open, end)
    } else if (open === 0 && body.includes(STARTS)) {
      drop(0, end)
      skipGap()
    } else if (open >= 0 && fits(open) && (isNote(body) || (cut && isFlatNotice(body)))) {
      drop(open, end)
      if (!out) skipGap()
    }
    open = -1
  }
  if (cut) {
    if (open < 0) {
      const tail = text.replace(/(?:…|\.\.\.)$/, '')
      const lt = tail.lastIndexOf('<')
      if (lt >= from && tail.length - lt >= MIN_CUT && OPEN.startsWith(tail.slice(lt))) open = lt
    }
    if (open >= from && fits(open)) drop(open, text.length)
  }
  return { text: out + restored(text.slice(from)), notices }
}

export const stripQuestionNote = (text: string, cut = false): string => read(text, cut).text

/** The questions of bots that the engine told of in a user message, in order. */
export const questionNotices = (text: string): QuestionNotice[] => (text.includes(OPEN) ? read(text, false).notices : [])
