import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import type { InboxItem } from '../../shared/inbox'
import { EngineHttpError } from '../engine-api/http'
import { InboxActions } from './actions'
import type { InboxStore } from './store'
import type { StateFile } from '../state-file'
import { LocalizedError } from '../../shared/i18n/errors'
import { currentOwnerName } from '../prefs'
import { tMain } from '../i18n'
import { currentReplyLanguageLine, withReplyLanguage } from '../reply-language'
import { withAnswerNote } from '../../shared/question-note'

/** `expired`: closed by itself, as older versions did after 3 days, or its card is lost (see `prune`). */
export type AskStatus = 'waiting' | 'answered' | 'expired' | 'superseded'
/** The conversation that a question was asked in. */
export interface AskOrigin { storedId: string; profile: string }
export interface AskRecord {
  askId: string
  key: string
  profile: string
  question: string
  why?: string
  origin?: AskOrigin
  options?: { label: string; description?: string; recommended?: boolean }[]
  multiSelect?: boolean
  taskId?: string
  board?: string
  /**
   * The attempt at the task whose worker asked: the block that ends it belongs to this question. 'none': somebody else
   * asked. Absent: not known (an older engine, or asked with an older version of the app).
   */
  attempt?: number | 'none'
  createdAt: number
  status: AskStatus
  answer?: string
  noAnswer?: boolean
  resolvedAt?: number
  fetchedAt?: number
}
export interface AskInput {
  question: string
  why?: string
  origin?: AskOrigin
  options?: AskRecord['options']
  multiSelect?: boolean
  taskId?: string
  board?: string
}
export interface MessageInput { message: string; taskId?: string }
export interface AskAnswer {
  ask_id: string
  status: AskStatus
  question: string
  answer?: string
  no_answer?: boolean
  answered_at?: string
}
/** `runId`: the attempt that runs now. */
export interface AskTask { status: string; assignee: string | null; runId?: number | null }
export interface AskKanban {
  /** Throws EngineHttpError 404 when the task is absent. */
  task(board: string, taskId: string): Promise<AskTask>
  comment(board: string, taskId: string, text: string): Promise<void>
  ready(board: string, taskId: string): Promise<void>
  /** Non-archived board slugs. */
  boards(): Promise<string[]>
}
/** The questions that workers ask by blocking their task, for the bot that gave it. */
export interface AskQuestions {
  /** `giver`: a bot's conversation gave the task and can answer. Null while the switch is off, or when the engine does not know such questions. */
  look(board: string, taskId: string): Promise<{ giver: boolean; open: boolean; withOwner: boolean } | null>
  /** From now on only the owner's answer moves the task. */
  toOwner(board: string, taskId: string): Promise<void>
  /** Counts one that a bot passed on. */
  passedOn(): void
}
export interface AskDeps {
  file: StateFile
  inbox: Pick<InboxStore, 'upsertExternal' | 'resolve' | 'close' | 'items' | 'isHeld' | 'dropHeld' | 'blockedSince'>
  kanban: AskKanban
  questions?: AskQuestions
  /** Puts an answer into the conversation that asked. Rejects when it did not get there. */
  tell?(origin: AskOrigin, text: string): Promise<void>
  now?: () => number
  newId?: () => string
}

/** What tells whether a block of the task is the question's own. */
type Asked = Pick<AskRecord, 'askId' | 'question' | 'taskId' | 'board' | 'attempt' | 'createdAt'>
interface State { v: 1; asks: AskRecord[] }

const KEEP_MS = 7 * 24 * 3600 * 1000
const askTheGiver = (taskId: string): string =>
  `The owner was not asked: the bot that gave you the task can answer. Block task ${taskId} with the question itself instead: kanban_block with kind "needs_input" and your whole question in plain text as the reason, without a signal ` +
  `(on the command line: hermes kanban block ${taskId} --kind needs_input '<your question>'). That bot reads it first, and the owner gets it if that bot cannot answer.`
const gone = (e: unknown): boolean => e instanceof EngineHttpError && e.status === 404
const titleOf = (text: string): string => {
  const line = text.trim().split(/\r?\n/)[0]
  return line.length > 120 ? line.slice(0, 119) + '…' : line
}

export class AskService extends EventEmitter {
  private asks: AskRecord[]
  private readonly now: () => number
  private readonly newId: () => string

  constructor(private readonly deps: AskDeps) {
    super()
    this.now = deps.now ?? Date.now
    this.newId = deps.newId ?? (() => 'ask_' + crypto.randomBytes(6).toString('hex'))
    const st = deps.file.read<State>({ v: 1, asks: [] })
    this.asks = Array.isArray(st?.asks) ? st.asks : []
    this.prune()
  }

  async message(profile: string, input: MessageInput): Promise<{ messageId: string }> {
    const messageId = this.newId()
    const text = input.message.trim()
    const item: InboxItem = {
      key: `ask-msg:${profile}:${messageId}`,
      kind: 'ask',
      title: titleOf(text),
      summary: input.taskId ? `${text}\n\n${tMain('inbox.ask.taskLine', { id: input.taskId })}` : text,
      who: this.who(profile),
      at: this.nowS(),
      ask: { askId: messageId, question: text, expectsAnswer: false, profile, taskId: input.taskId }
    } as InboxItem
    if (this.deps.inbox.upsertExternal(item)) this.emit('items', [item])
    return { messageId }
  }

  /** `passedOn`: the task already waits with this question, so it needs no block. */
  async ask(profile: string, input: AskInput): Promise<{ askId: string; supersededAskId?: string; passedOn?: true }> {
    const found = input.taskId ? await this.findTask(input.taskId, input.board) : undefined
    const board = found?.board
    const look = found && input.taskId ? await this.look(found.board, input.taskId) : null
    if (look?.giver && input.taskId && found?.task.status === 'running' && found.task.assignee === profile) throw new Error(askTheGiver(input.taskId))
    // The app's own question of the task ends here too, whatever the switch says by now.
    const held = !!found && this.deps.inbox.isHeld(`kanban:${found.board}:${input.taskId}`)
    const shown = !!found && this.showsQuestion(found.board, input.taskId)
    const before = found ? this.passedOnAsks(found.board, input.taskId) : []
    const open = look ? look.open : found?.task.status === 'blocked' && (held || shown || before.length > 0)
    // The engine calls no question open in triage, where a task may also be just an idea, or put there by hand. One that is
    // held never came from there.
    const triage = found?.task.status === 'triage' && (shown || before.some((i) => i.ask?.triage))
    const passedOn = open || triage
    const askId = this.newId()
    // Legacy path (profile 'unknown'): every bot shares it, so a task-less question gets its own thread instead of superseding another bot's.
    const key = `ask:${profile}:${input.taskId ?? (profile === 'unknown' ? askId : profile)}`
    let supersededAskId: string | undefined
    const old = this.asks.find((a) => a.key === key && a.status === 'waiting')
    if (old) {
      old.status = 'superseded'
      old.resolvedAt = this.now()
      supersededAskId = old.askId
    }
    // Always a fresh item: a closed predecessor (answered in the last 24 h) must not swallow the new question.
    this.deps.inbox.resolve(key)
    const now = this.now()
    const rec: AskRecord = {
      askId, key, profile, question: input.question, why: input.why, origin: input.origin, options: input.options, multiSelect: input.multiSelect,
      taskId: input.taskId, board, createdAt: now, status: 'waiting',
      ...(found ? { attempt: this.attemptOf(profile, input, found.task) } : {})
    }
    this.asks.push(rec)
    this.save()
    const item: InboxItem = {
      key,
      kind: 'ask',
      title: titleOf(input.question),
      summary: input.question,
      who: this.who(profile),
      at: Math.floor(now / 1000),
      ask: { askId, question: input.question, why: input.why, options: input.options, multiSelect: input.multiSelect, expectsAnswer: true, profile, taskId: input.taskId, board, ...(triage ? { triage } : {}) },
      ...(passedOn ? { question: true } : {})
    } as InboxItem
    if (this.deps.inbox.upsertExternal(item)) this.emit('items', [item])
    if (passedOn && board && input.taskId) await this.passOn(board, input.taskId, open, look?.withOwner || before.length > 0)
    return { askId, ...(supersededAskId ? { supersededAskId } : {}), ...(passedOn ? { passedOn } : {}) }
  }

  /** A worker has no conversation that it asks from; the bot that gave the task may be the same one, and has. */
  private attemptOf(profile: string, { origin }: AskInput, { status, assignee, runId }: AskTask): AskRecord['attempt'] {
    const isWorker = status === 'running' && !origin && (assignee === profile || profile === 'unknown')
    return isWorker ? (runId ?? undefined) : 'none'
  }

  /** A failure only means that the question goes its usual way. */
  private async look(board: string, taskId: string): ReturnType<AskQuestions['look']> {
    try {
      return (await this.deps.questions?.look(board, taskId)) ?? null
    } catch (e) {
      console.error(`[inbox] the engine did not say whether ${taskId} has a question`, e)
      return null
    }
  }

  /** The owner sees a worker's question of the task. */
  private showsQuestion(board: string, taskId: string | undefined): boolean {
    const key = `kanban:${board}:${taskId}`
    return this.deps.inbox.items().some((i) => i.key === key && i.question && !i.closed)
  }

  /** The open questions to the owner that took the place of a worker's question of the task. */
  private passedOnAsks(board: string, taskId: string | undefined): InboxItem[] {
    return this.deps.inbox.items().filter((i) => i.question && !i.closed && i.ask?.board === board && i.ask.taskId === taskId)
  }

  /** The bot's question takes the place of the one that the task is blocked with. */
  private async passOn(board: string, taskId: string, open: boolean, ownerHasIt: boolean): Promise<void> {
    const { inbox, questions } = this.deps
    const key = `kanban:${board}:${taskId}`
    const held = inbox.dropHeld(key)
    const shown = inbox.items().some((i) => i.key === key && !i.closed)
    inbox.resolve(key)
    // In triage the owner had it from the start, and the engine lets no bot answer it.
    if (!open) return
    // One that the owner has seen is counted already, also when the engine could not be told of it.
    if (held || (!shown && !ownerHasIt)) questions?.passedOn()
    try {
      await questions?.toOwner(board, taskId)
    } catch (e) {
      console.error(`[inbox] the engine was not told that the owner has the question of ${taskId}`, e)
    }
  }

  /** What the task of an open question has been blocked with since, when that is not the question's own block. */
  newerBlock(askId: string): InboxItem | null {
    const rec = this.asks.find((a) => a.askId === askId)
    return rec ? this.newer(rec) : null
  }

  private newer({ taskId, board, attempt, createdAt }: Asked): InboxItem | null {
    const block = taskId && board ? this.deps.inbox.blockedSince(board, taskId, Math.floor(createdAt / 1000)) : null
    if (!block || attempt === 'none') return block
    // The worker asked, then blocked its task for it without naming the question. A block of a later attempt is another one;
    // when it cannot be told, the answer is taken to be what the task waits for.
    return attempt !== undefined && block.attempt !== undefined && block.attempt !== attempt ? block : null
  }

  /** The conversation that the question was asked in. */
  originOf(askId: string): AskOrigin | undefined {
    return this.asks.find((a) => a.askId === askId)?.origin
  }

  /** `tell: false`: the bot wrote the answer down itself. It can still be fetched, as a later run of the bot may wait for it. */
  async answer(key: string, text: string, o: { tell?: boolean } = {}): Promise<void> {
    const t = text.trim()
    if (!t) throw new LocalizedError('inbox.emptyAnswerDot')
    const rec = this.asks.find((a) => a.key === key && a.status === 'waiting')
    if (!rec) throw new LocalizedError('inbox.questionClosed')
    // Without a task there is nothing to wait for before it counts as answered, so a second click cannot send it again.
    if (rec.taskId) await this.deliver(rec, withReplyLanguage(`${currentOwnerName()}'s answer to your question (${rec.askId}): ${t}`))
    rec.status = 'answered'
    rec.answer = t
    rec.resolvedAt = this.now()
    this.save()
    // Another question may have come under this key while the answer was delivered.
    const now = this.deps.inbox.items().find((i) => i.key === key)
    if (!now || now.ask?.askId === rec.askId) this.deps.inbox.close(key, 'answered')
    // The question is named there: in a conversation whose helper asked, nobody has seen the id. The owner sees their answer.
    if (!rec.taskId && rec.origin && o.tell !== false) {
      const message = withAnswerNote(t, { question: titleOf(rec.question), askId: rec.askId }, currentOwnerName(), currentReplyLanguageLine())
      await this.tell(rec, rec.origin, message)
    }
  }

  /** The bot need not fetch an answer that reached its conversation; after a failure it still can. */
  private async tell(rec: AskRecord, origin: AskOrigin, message: string): Promise<void> {
    if (!this.deps.tell) return
    try {
      await this.deps.tell(origin, message)
    } catch (e) {
      console.error(`[inbox] the answer to ${rec.askId} did not reach the conversation that asked`, e)
      return
    }
    rec.fetchedAt = this.now()
    this.save()
  }

  async closeAsk(item: InboxItem): Promise<void> {
    const ask = item.ask
    if (!ask) return
    const rec = this.asks.find((a) => a.askId === ask.askId)
    if (rec && rec.status !== 'waiting') return
    await this.deliver(rec ?? { ...ask, attempt: 'none', createdAt: item.at * 1000 }, InboxActions.NO_ANSWER_TEXT)
    if (!rec || rec.status !== 'waiting') return
    rec.status = 'answered'
    rec.noAnswer = true
    rec.resolvedAt = this.now()
    this.save()
  }

  getAnswer(profile: string, askId: string): AskAnswer {
    const rec = this.asks.find((a) => a.askId === askId && a.profile === profile)
    if (!rec) throw new LocalizedError('inbox.questionUnknown')
    if (rec.status === 'answered' || rec.status === 'expired') {
      rec.fetchedAt = this.now()
      this.save()
    }
    return this.view(rec)
  }

  pendingAnswers(profile: string): AskAnswer[] {
    const out = this.asks.filter((a) => a.profile === profile && !a.taskId && (a.status === 'answered' || a.status === 'expired') && a.fetchedAt === undefined)
    if (out.length) {
      for (const r of out) r.fetchedAt = this.now()
      this.save()
    }
    return out.map((r) => this.view(r))
  }

  private view(r: AskRecord): AskAnswer {
    const v: AskAnswer = { ask_id: r.askId, status: r.status, question: r.question }
    if (r.answer !== undefined) v.answer = r.answer
    if (r.noAnswer) v.no_answer = true
    if (r.resolvedAt !== undefined && (r.status === 'answered' || r.status === 'expired')) v.answered_at = new Date(r.resolvedAt).toISOString()
    return v
  }

  private who(profile: string): string {
    return profile === 'unknown' ? tMain('inbox.ask.unknownBot') : profile
  }

  private nowS(): number {
    return Math.floor(this.now() / 1000)
  }

  /**
   * Comment (and ready when it waits for the answer) on the asked-about task; a vanished task is skipped. A task that was
   * blocked with something else since the question was asked does not wait for this answer: it gets the comment only.
   */
  private async deliver(q: Asked, text: string): Promise<void> {
    const { askId, taskId, board } = q
    if (!taskId || !board) return
    const k = this.deps.kanban
    const isEarlier = () => this.newer(q) !== null
    try {
      let status: string
      try {
        status = (await k.task(board, taskId)).status
      } catch (e) {
        if (gone(e)) return
        throw e
      }
      const about = isEarlier() ? `About an earlier question of this task (${askId}: "${titleOf(q.question)}"), not about what the task waits for now.\n` : ''
      await k.comment(board, taskId, about + text)
      // Again: it may have come while the comment was written.
      if (isEarlier()) return
      const fromTriage = this.deps.inbox.items().some((i) => i.ask?.askId === askId && i.ask.triage)
      if (status === 'blocked' || (fromTriage && status === 'triage')) await k.ready(board, taskId)
    } catch {
      throw new LocalizedError('inbox.deliverFailed')
    }
  }

  private async findTask(taskId: string, board?: string): Promise<{ board: string; task: AskTask }> {
    const k = this.deps.kanban
    if (board) {
      try {
        return { board, task: await k.task(board, taskId) }
      } catch (e) {
        if (gone(e)) throw new LocalizedError('inbox.noTaskOnBoard', { board, taskId })
        throw new LocalizedError('inbox.taskLookupFailed')
      }
    }
    const hits: { board: string; task: AskTask }[] = []
    try {
      for (const b of await k.boards()) {
        try {
          hits.push({ board: b, task: await k.task(b, taskId) })
        } catch (e) {
          if (!gone(e)) throw e
        }
      }
    } catch {
      throw new LocalizedError('inbox.taskLookupFailed')
    }
    if (hits.length === 0) throw new LocalizedError('inbox.noTaskAny', { taskId })
    if (hits.length > 1) throw new LocalizedError('inbox.taskOnManyBoards', { taskId, boards: hits.map((h) => h.board).join(', ') })
    return hits[0]
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_MS
    // A question whose card is still open waits for the owner, however long. Without one nobody can answer it any more.
    const open = new Set(this.deps.inbox.items().filter((i) => i.kind === 'ask' && !i.closed).map((i) => i.ask?.askId))
    for (const a of this.asks) if (a.status === 'waiting' && a.createdAt < cutoff && !open.has(a.askId)) {
      a.status = 'expired'
      a.resolvedAt = this.now()
    }
    this.asks = this.asks.filter((a) => a.resolvedAt === undefined || a.resolvedAt >= cutoff)
  }

  private save(): void {
    this.prune()
    this.deps.file.write({ v: 1, asks: this.asks } satisfies State)
  }
}
