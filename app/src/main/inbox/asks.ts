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
import { withReplyLanguage } from '../reply-language'

export type AskStatus = 'waiting' | 'answered' | 'expired' | 'superseded'
export interface AskRecord {
  askId: string
  key: string
  profile: string
  question: string
  options?: { label: string; description?: string; recommended?: boolean }[]
  multiSelect?: boolean
  taskId?: string
  board?: string
  createdAt: number
  status: AskStatus
  answer?: string
  noAnswer?: boolean
  resolvedAt?: number
  fetchedAt?: number
}
export interface AskInput {
  question: string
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
export interface AskKanban {
  /** Throws EngineHttpError 404 when the task is absent. */
  taskStatus(board: string, taskId: string): Promise<string>
  comment(board: string, taskId: string, text: string): Promise<void>
  ready(board: string, taskId: string): Promise<void>
  /** Non-archived board slugs. */
  boards(): Promise<string[]>
}
export interface AskDeps {
  file: StateFile
  inbox: Pick<InboxStore, 'upsertExternal' | 'resolve' | 'close' | 'items'>
  kanban: AskKanban
  now?: () => number
  newId?: () => string
}

interface State { v: 1; asks: AskRecord[] }

const KEEP_MS = 7 * 24 * 3600 * 1000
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

  async ask(profile: string, input: AskInput): Promise<{ askId: string; supersededAskId?: string }> {
    const board = input.taskId ? await this.findBoard(input.taskId, input.board) : undefined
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
    const rec: AskRecord = {
      askId, key, profile, question: input.question, options: input.options, multiSelect: input.multiSelect,
      taskId: input.taskId, board, createdAt: this.now(), status: 'waiting'
    }
    this.asks.push(rec)
    this.save()
    const item: InboxItem = {
      key,
      kind: 'ask',
      title: titleOf(input.question),
      summary: input.question,
      who: this.who(profile),
      at: this.nowS(),
      ask: { askId, question: input.question, options: input.options, multiSelect: input.multiSelect, expectsAnswer: true, profile, taskId: input.taskId, board }
    } as InboxItem
    if (this.deps.inbox.upsertExternal(item)) this.emit('items', [item])
    return supersededAskId ? { askId, supersededAskId } : { askId }
  }

  async answer(key: string, text: string): Promise<void> {
    const t = text.trim()
    if (!t) throw new LocalizedError('inbox.emptyAnswerDot')
    const rec = this.asks.find((a) => a.key === key && a.status === 'waiting')
    if (!rec) throw new LocalizedError('inbox.questionClosed')
    await this.deliver(rec.askId, rec.taskId, rec.board, withReplyLanguage(`${currentOwnerName()}'s answer to your question (${rec.askId}): ${t}`))
    rec.status = 'answered'
    rec.answer = t
    rec.resolvedAt = this.now()
    this.save()
    this.deps.inbox.close(key, 'answered')
  }

  async closeAsk(item: InboxItem, reason: 'no-answer' | 'expired'): Promise<void> {
    const ask = item.ask
    if (!ask) return
    const rec = this.asks.find((a) => a.askId === ask.askId)
    if (rec && rec.status !== 'waiting') return
    await this.deliver(ask.askId, rec?.taskId ?? ask.taskId, rec?.board ?? ask.board, InboxActions.NO_ANSWER_TEXT)
    if (!rec || rec.status !== 'waiting') return
    if (reason === 'expired') rec.status = 'expired'
    else {
      rec.status = 'answered'
      rec.noAnswer = true
    }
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

  /** Comment (and ready when blocked) on the asked-about task; a vanished task is skipped. */
  private async deliver(askId: string, taskId: string | undefined, board: string | undefined, text: string): Promise<void> {
    if (!taskId || !board) return
    const k = this.deps.kanban
    try {
      let status: string
      try {
        status = await k.taskStatus(board, taskId)
      } catch (e) {
        if (gone(e)) return
        throw e
      }
      await k.comment(board, taskId, text)
      if (status === 'blocked') await k.ready(board, taskId)
    } catch {
      throw new LocalizedError('inbox.deliverFailed')
    }
  }

  private async findBoard(taskId: string, board?: string): Promise<string> {
    const k = this.deps.kanban
    if (board) {
      try {
        await k.taskStatus(board, taskId)
        return board
      } catch (e) {
        if (gone(e)) throw new LocalizedError('inbox.noTaskOnBoard', { board, taskId })
        throw new LocalizedError('inbox.taskLookupFailed')
      }
    }
    const hits: string[] = []
    try {
      for (const b of await k.boards()) {
        try {
          await k.taskStatus(b, taskId)
          hits.push(b)
        } catch (e) {
          if (!gone(e)) throw e
        }
      }
    } catch {
      throw new LocalizedError('inbox.taskLookupFailed')
    }
    if (hits.length === 0) throw new LocalizedError('inbox.noTaskAny', { taskId })
    if (hits.length > 1) throw new LocalizedError('inbox.taskOnManyBoards', { taskId, boards: hits.join(', ') })
    return hits[0]
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_MS
    // A question whose card is still open never expires here (the timer or the owner decides).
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
