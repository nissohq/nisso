import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as z from 'zod'
import type { AskService } from '../inbox/asks'
import type { TalkService } from '../inbox/talks'
import { currentLanguage, currentOwnerName, currentToolAliasSlug } from '../prefs'
import { englishLanguageName, uiNames } from '../reply-language'
import { advertise, callOrigin, safe, type Args } from './tool-kit'
import { IDENTITY } from '../../shared/identity'
import { APP_NAMES } from '../../shared/coexist'
import { MACHINE_TEXT } from '../../shared/owner-text'

export type AskToolsService = Pick<AskService, 'message' | 'ask' | 'getAnswer' | 'pendingAnswers'>

/** Writes down what the owner decided in a conversation. */
export type AnswerRecorder = Pick<TalkService, 'record'>

export const INBOX_TOOL_NAMES = ['message_owner', 'ask_owner', 'get_owner_answer'] as const
export type InboxToolName = (typeof INBOX_TOOL_NAMES)[number]

/**
 * Old tool names still called by existing bot skills, named after the owner (`message_<slug>`, `ask_<slug>`,
 * `get_<slug>_answer`); registered as aliases of the new tools. The slug is the one frozen in prefs
 * (`toolAliasSlug`, from the owner name at first use), so a rename never changes them. None when the slug is empty or
 * `owner`. Keyed by the new name.
 */
export function legacyInboxToolAliases(slug: string = currentToolAliasSlug()): Partial<Record<InboxToolName, string>> {
  if (!slug || slug === 'owner') return {}
  return { message_owner: `message_${slug}`, ask_owner: `ask_${slug}`, get_owner_answer: `get_${slug}_answer` }
}
export const rateLimitText = (): string => `You have already sent 10 messages to ${currentOwnerName()} this hour. Do not try again, put it in your reply.`
// English and Hungarian words for a secret: the bot may ask in either language.
export const SECRET_REQUEST = /jelsz(?:ó|o|av)|passw(?:or)?d|\btoken\b|api[\s_-]?(?:key|kulcs)/i
const SECRET_REFUSAL =
  `You cannot ask for a password, key or token this way. Use the vault signal: block the task as the ${APP_NAMES.signalSkill} skill says (vault-key, access or 2fa).`

const MAX_TEXT = 2000
/** The headline of a card: one question, its background goes into `why` and the rest into a file. */
const MAX_QUESTION = 400
const MAX_WHY = 500
const MAX_DETAILS = 500
const MAX_LABEL = 120
const MAX_DESCRIPTION = 300

/** Rolling-window call counter per profile (message_owner + ask_owner and their legacy aliases share it). `now` is unix seconds. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly max = 10,
    private readonly windowS = 3600,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  private recent(profile: string): number[] {
    const cutoff = this.now() - this.windowS
    const r = (this.hits.get(profile) ?? []).filter((t) => t > cutoff)
    if (r.length) this.hits.set(profile, r)
    else this.hits.delete(profile)
    return r
  }

  full(profile: string): boolean {
    return this.recent(profile).length >= this.max
  }

  release(profile: string): void {
    this.hits.get(profile)?.pop()
  }

  hit(profile: string): void {
    const r = this.recent(profile)
    r.push(this.now())
    this.hits.set(profile, r)
  }
}

const bad = (m: string): never => { throw new Error(m) }

/** Refuses text for the owner that holds what only the bots read. */
export function checkForOwner(field: string, value: string | undefined, owner: string): void {
  if (value && MACHINE_TEXT.test(value))
    bad(`\`${field}\` is read by ${owner} on a card. Write it without tool names, task or question ids, signals and error messages: name a task by its title. Then call again.`)
}

/** A file path or a web address that the card opens. */
function details(v: unknown): string | undefined {
  const d = optString(v, 'details')
  if (!d) return undefined
  if (d.length > MAX_DETAILS) return bad('`details` can be at most 500 characters.')
  return /^(?:~\/|\/|https?:\/\/)\S/.test(d) ? d : bad('`details` is one file path (starting with / or ~/) or one web address (https://...).')
}

function text(v: unknown, empty: string, long: string): string {
  const t = typeof v === 'string' ? v.trim() : ''
  if (!t) return bad(empty)
  return t.length > MAX_TEXT ? bad(long) : t
}

function optString(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') return bad(`${name} must be text.`)
  return v.trim() === '' ? undefined : v.trim()
}

type Option = { label: string; description?: string; recommended?: boolean }

function parseOptions(a: Args): Option[] | undefined {
  const raw = a.options
  if (raw === undefined || raw === null) {
    if (a.multi_select === true) bad('multi_select can only be used with options.')
    if (a.recommended !== undefined && a.recommended !== null) bad('recommended must be the label of an option.')
    return undefined
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) return bad('Give 2–6 options.')
  const out = raw.map((o): Option => {
    const r = (o && typeof o === 'object' ? o : {}) as Record<string, unknown>
    const label = typeof r.label === 'string' ? r.label.trim() : ''
    if (!label || label.length > MAX_LABEL) return bad('An option label cannot be empty and can be at most 120 characters.')
    const opt: Option = { label }
    if (r.description !== undefined && r.description !== null) {
      if (typeof r.description !== 'string' || r.description.length > MAX_DESCRIPTION) return bad('An option description can be at most 300 characters.')
      if (r.description.trim() !== '') opt.description = r.description.trim()
    }
    return opt
  })
  if (a.recommended !== undefined && a.recommended !== null) {
    const hit = out.find((o) => o.label === (typeof a.recommended === 'string' ? a.recommended.trim() : a.recommended))
    if (!hit) return bad('recommended must be the label of an option.')
    hit.recommended = true
  }
  return out
}

const MESSAGE_SCHEMA = advertise({
  message: z.string().describe('The message to the owner (non-empty, at most 2000 characters). The first sentence is the headline of the card: say in it what happened. No tool names, ids or error messages.'),
  task_id: z.string().optional().describe('Id of the related kanban task (optional): the card names the task by its title.'),
  board: z.string().optional().describe('The task\'s board, if you know it.')
})
const ASK_SCHEMA = advertise({
  question: z.string().describe('The question as the owner reads it on the card: one question in one or two sentences that make sense without opening the task, at most 400 characters. No tool names, ids or error messages; background goes into `why`, long text into a file named in `details`.'),
  why: z.string().describe('What is missing and why the answer matters, in one or two sentences the owner understands without opening the task. At most 500 characters.'),
  details: z.string().optional().describe('Where the owner reads the rest: one file path (/... or ~/...) or one web address. The card opens it.'),
  options: z.array(z.object({
    label: z.string().describe('Option label (non-empty, at most 120 characters).'),
    description: z.string().optional().describe('Short explanation (at most 300 characters).')
  })).optional().describe('2–6 possible answers; without them the answer is free text.'),
  multi_select: z.boolean().optional().describe('More than one option can be chosen (only with options).'),
  task_id: z.string().optional().describe('The task the question blocks; you get the answer as a comment.'),
  board: z.string().optional().describe('The task\'s board; only needed when the task_id exists on more than one board.'),
  recommended: z.string().optional().describe('Label of the recommended option.')
})
const ANSWER_SCHEMA = advertise({
  ask_id: z.string().optional().describe('Id of the question; without it, every new answer not fetched yet comes back.')
})

const RECORD_SCHEMA = advertise({
  decision: z.string().describe('What the owner decided, complete and in their sense (non-empty, at most 2000 characters).'),
  task_id: z.string().optional().describe('The task that the question is about. Give either this or ask_id.'),
  board: z.string().optional().describe('The task\'s board; only needed when the task_id exists on more than one board.'),
  ask_id: z.string().optional().describe('Id of the question. Give either this or task_id.')
})

/** `recorder`: only for a bot of the owner's own; without it there is no record_owner_answer. */
export function registerInboxTools(server: McpServer, asks: AskToolsService, profile: string, limiter: RateLimiter, recorder?: AnswerRecorder): void {
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    if (limiter.full(profile)) return bad(rateLimitText())
    // Reserve the slot before the awaited call (parallel calls must not slip past the limit); a failed call gives it back.
    limiter.hit(profile)
    try {
      return await call()
    } catch (e) {
      limiter.release(profile)
      throw e
    }
  }

  const owner = currentOwnerName()
  const language = englishLanguageName(currentLanguage())
  const needsYou = uiNames.needsYou()
  const aliases = legacyInboxToolAliases()
  /** The tool and, right after it, its owner-named legacy alias (if any). */
  const register = (name: InboxToolName, description: string, inputSchema: ReturnType<typeof advertise>, handler: ReturnType<typeof safe>): void => {
    server.registerTool(name, { description, inputSchema }, handler)
    const legacy = aliases[name]
    if (legacy) server.registerTool(legacy, { description: `Deprecated alias of ${name}. ${description}`, inputSchema }, handler)
  }

  const messageDescription =
    `One-way notification to ${owner} (it goes to the ${needsYou} list of ${IDENTITY.productName}, without a reply): finished work, a warning, useful information. ` +
    'If you need a decision or an answer from them, use ask_owner. At most 10 calls per hour (message_owner + ask_owner together). ' +
    `Do not send a password, key or code this way: use the vault signal (${APP_NAMES.signalSkill} skill).`
  const messageHandler = safe(async (a: Args) => {
    const message = text(a.message, 'The message cannot be empty.', 'The message can be at most 2000 characters.')
    const taskId = optString(a.task_id, 'task_id')
    const board = optString(a.board, 'board')
    checkForOwner('message', message, owner)
    await guarded(() => asks.message(profile, { message, taskId, board }))
    return { ok: true }
  })
  register('message_owner', messageDescription, MESSAGE_SCHEMA, messageHandler)

  const askDescription =
    `Asks ${owner} a question: it shows up as a card on the ${needsYou} list, and they answer on the card. Use it when you need a decision or missing information and cannot go on at your own discretion. ` +
    'With options (2–6) the answer comes faster. If you give a task_id, block the task with the signal that the reply names, and you get the answer as a comment; without a task, it comes as a message into this conversation, and get_owner_answer returns one that could not. ' +
    `Write it for ${owner}, in ${language}: they see only the card. The question is its headline, \`why\` its background, and a long text goes into a file named in \`details\`. ` +
    `If a question about your own task is refused, first fix what the error names and call again. If it is still refused, block the task with only the question as the reason, unless you really need a secret: in ${language}, the question in the first sentence, then at most two sentences of background and the path of the file with the details. Never write the error, a tool name or an id into it. ` +
    'If a bot asked you about a task that you gave it, give that task_id to pass the question on; the answer goes to the task by itself. ' +
    'A newer question on the same task (without a task: from the same bot) replaces the old one. At most 10 calls per hour (message_owner + ask_owner together). ' +
    `You NEVER ask for a password, key, token or code this way: use a vault signal (${APP_NAMES.signalSkill} skill: vault-key, access, 2fa).`
  const askHandler = safe(async (a: Args, extra) => {
    const question = text(a.question, 'The question cannot be empty.', 'The question can be at most 2000 characters.')
    if (question.length > MAX_QUESTION) return bad(`The question can be at most ${MAX_QUESTION} characters: ask one question in one or two sentences, put the background into \`why\` and the long text into a file named in \`details\`. Then call again.`)
    const more = details(a.details)
    const options = parseOptions(a)
    const taskId = optString(a.task_id, 'task_id')
    const board = optString(a.board, 'board')
    const why = optString(a.why, 'why')
    if (SECRET_REQUEST.test(question) || SECRET_REQUEST.test(why ?? '') || options?.some((o) => SECRET_REQUEST.test(o.label) || SECRET_REQUEST.test(o.description ?? ''))) return bad(SECRET_REFUSAL)
    if (!why) return bad('Say in `why` what is missing and why the answer matters, then ask again.')
    if (why.length > MAX_WHY) return bad('`why` can be at most 500 characters.')
    checkForOwner('question', question, owner)
    checkForOwner('why', why, owner)
    for (const o of options ?? []) {
      checkForOwner('options.label', o.label, owner)
      checkForOwner('options.description', o.description, owner)
    }
    const r = await guarded(() => asks.ask(profile, { question, why, ...(more ? { details: more } : {}), origin: callOrigin(extra, profile), options, multiSelect: a.multi_select === true ? true : undefined, taskId, board }))
    const out: Record<string, unknown> = { ask_id: r.askId, status: 'waiting' }
    if (r.supersededAskId) out.superseded_ask_id = r.supersededAskId
    out.note = r.passedOn
      ? 'The question is passed on. Do not block or unblock the task: the answer goes to it by itself. Go on with other work.'
      : 'If there is a task_id: block the task with needs_input, with the {"type":"ask","ask_id":"<id>"} signal in the block reason. You get the answer as a comment. Without a task, it comes as a message into this conversation; get_owner_answer returns one that could not.'
    return out
  })
  register('ask_owner', askDescription, ASK_SCHEMA, askHandler)

  const answerDescription =
    `Fetches ${owner}'s answer to one of your questions (ask_id), or without ask_id every new answer not fetched yet. An answer comes back in the list only once. It does not count toward the hourly limit.`
  const answerHandler = safe((a: Args) => {
    const id = optString(a.ask_id, 'ask_id')
    return id ? asks.getAnswer(profile, id) : { answers: asks.pendingAnswers(profile) }
  })
  register('get_owner_answer', answerDescription, ANSWER_SCHEMA, answerHandler)

  if (!recorder) return
  const recordDescription = `Writes down ${owner}'s decision on an open question after they told it to you in this conversation. Never use it for your own decision or a guess.`
  const recordHandler = safe(async (a: Args) => {
    const decision = text(a.decision, 'The decision cannot be empty.', 'The decision can be at most 2000 characters.')
    const taskId = optString(a.task_id, 'task_id')
    const askId = optString(a.ask_id, 'ask_id')
    const board = optString(a.board, 'board')
    if (!taskId === !askId) return bad('Give either task_id or ask_id.')
    await recorder.record(profile, { decision, taskId, board, askId })
    return { ok: true, note: 'The decision is written down and the question is closed. If it was about a task, the task goes on with it: do not comment on it or unblock it.' }
  })
  server.registerTool('record_owner_answer', { description: recordDescription, inputSchema: RECORD_SCHEMA }, recordHandler)
}
